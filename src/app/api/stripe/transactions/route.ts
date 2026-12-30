import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { stripe } from "@/utils/stripe/server";

function getAuthedClient(req: NextRequest) {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || "";
  const supabaseKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || "";
  const authHeader = req.headers.get("Authorization");
  return createClient(supabaseUrl, supabaseKey, {
    global: { headers: { Authorization: authHeader || "" } },
  });
}

async function getOrgId(supabase: any) {
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return null;
  const { data: profile } = await supabase
    .from("profiles")
    .select("organization_id")
    .eq("id", user.id)
    .single();
  return profile?.organization_id || null;
}

export async function GET(req: NextRequest) {
  const supabase = getAuthedClient(req);
  const orgId = await getOrgId(supabase);
  if (!orgId) return NextResponse.json({ error: "Non autorizzato" }, { status: 401 });

  const { data, error } = await supabase
    .from("stripe_transactions")
    .select("*, properties(name), bookings(guest_name, check_in_date, check_out_date)")
    .eq("organization_id", orgId)
    .order("created_at", { ascending: false });

  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json({ transactions: data || [] });
}

export async function POST(req: NextRequest) {
  const supabase = getAuthedClient(req);
  const orgId = await getOrgId(supabase);
  if (!orgId) return NextResponse.json({ error: "Non autorizzato" }, { status: 401 });

  try {
    const body = await req.json();
    const { booking_id, guest_name, guest_email, property_id, amount, reason, capture_method, immediate } = body;

    const value = Number(amount);
    if (!value || value <= 0) return NextResponse.json({ error: "Importo non valido" }, { status: 400 });
    if (!booking_id && !guest_name) return NextResponse.json({ error: "Nome ospite richiesto" }, { status: 400 });
    if (!booking_id && !guest_email) return NextResponse.json({ error: "Email ospite richiesta" }, { status: 400 });

    let effectivePropertyId = property_id || null;
    let effectiveGuestName = guest_name;
    let effectiveGuestEmail = guest_email;

    if (booking_id) {
      const { data: booking, error: bkError } = await supabase
        .from("bookings")
        .select("id, guest_name, guest_email, property_id, organization_id, contact_id")
        .eq("id", booking_id)
        .single();

      if (bkError || !booking) return NextResponse.json({ error: "Prenotazione non trovata" }, { status: 404 });
      if (booking.organization_id !== orgId) return NextResponse.json({ error: "Prenotazione non autorizzata" }, { status: 403 });

      effectivePropertyId = booking.property_id;

      // Preferisci i dati del contatto CRM collegato (sempre aggiornati dal CRM)
      let contact: any = null;
      if ((booking as any).contact_id) {
        const { data: c } = await supabase
          .from("contacts")
          .select("first_name, last_name, email")
          .eq("id", (booking as any).contact_id)
          .maybeSingle();
        contact = c;
      }
      const contactName = contact ? `${contact.first_name || ""} ${contact.last_name || ""}`.trim() : "";
      effectiveGuestName = contactName || booking.guest_name || guest_name;
      effectiveGuestEmail = contact?.email || booking.guest_email || guest_email;
    }

    if (!effectiveGuestName) return NextResponse.json({ error: "Nome ospite richiesto" }, { status: 400 });
    // L'email è obbligatoria solo per le transazioni senza prenotazione (il form "Nuova Transazione").
    // Per una prenotazione può mancare (ospiti senza contatto CRM): il PaymentIntent nasce comunque.
    if (!booking_id && !effectiveGuestEmail) return NextResponse.json({ error: "Email ospite richiesta" }, { status: 400 });

    const effectiveCaptureMethod = capture_method === "manual" ? "manual" : "automatic";
    const origin = req.headers.get("origin") || process.env.NEXT_PUBLIC_SITE_URL || "";

    // Il PaymentIntent viene creato SU RICHIESTA (quando l'ospite clicca "Autorizza"/"Paga").
    // Qui registriamo solo la voce "in attesa": appena il PaymentIntent esiste (creato al click),
    // aggiorniamo la riga con payment_intent_id/payment_link reali.
    const { data: row, error: insertError } = await supabase
      .from("stripe_transactions")
      .insert({
        organization_id: orgId,
        property_id: effectivePropertyId,
        booking_id: booking_id || null,
        payment_intent_id: null,
        guest_name: effectiveGuestName,
        guest_email: effectiveGuestEmail,
        amount: value,
        reason: reason || null,
        capture_method: effectiveCaptureMethod,
        status: "pending",
        payment_link: null,
      })
      .select()
      .single();

    if (insertError) {
      console.error("[stripe/transactions] insert failed", insertError);
      return NextResponse.json({ error: "Errore nel salvataggio transazione" }, { status: 500 });
    }

    // Se il chiamante chiede subito il link (es. creazione manuale da pagina /stripe), crea il PI ora.
    if (immediate === true) {
      const pi = await stripe.paymentIntents.create({
        amount: Math.round(value * 100),
        currency: "eur",
        capture_method: effectiveCaptureMethod,
        description: reason || "Pagamento",
        metadata: {
          organization_id: orgId,
          property_id: effectivePropertyId || "",
          booking_id: booking_id || "",
          guest_name: effectiveGuestName,
          guest_email: effectiveGuestEmail,
          reason: reason || "",
          stripe_tx_id: row.id,
        },
        automatic_payment_methods: { enabled: true },
      });
      const paymentLink = `${origin}/stripe-pay/${pi.id}`;
      await supabase.from("stripe_transactions").update({ payment_intent_id: pi.id, payment_link: paymentLink }).eq("id", row.id);
      return NextResponse.json({ transaction: { ...row, payment_intent_id: pi.id, payment_link: paymentLink }, payment_link: paymentLink }, { status: 201 });
    }

    return NextResponse.json({ transaction: row, payment_link: null, pending_creation: true }, { status: 201 });
  } catch (err: any) {
    console.error("[stripe/transactions]", err);
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
