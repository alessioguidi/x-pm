import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { stripe } from "@/utils/stripe/server";

const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!
);

/**
 * POST { stripe_transaction_id } oppure { payment_intent_id }
 *
 * - Se arriva un payment_intent_id, restituisce il link di pagamento per quella transazione.
 * - Se arriva lo stripe_transaction_id di una voce "in attesa" (PaymentIntent non ancora creato),
 *   CREA il PaymentIntent solo ora (al click del cliente) e aggiorna la riga.
 *   Per le cauzioni (capture_method = manual) crea una pre-autorizzazione, nessun addebito.
 */
export async function POST(req: NextRequest) {
  try {
    const { payment_intent_id, stripe_transaction_id, booking_id } = await req.json();
    if (!payment_intent_id && !stripe_transaction_id) {
      return NextResponse.json({ error: "payment_intent_id o stripe_transaction_id richiesto" }, { status: 400 });
    }

    const origin = req.headers.get("origin") || process.env.NEXT_PUBLIC_SITE_URL || "";
    let tx: any = null;

    if (stripe_transaction_id) {
      const { data } = await supabase
        .from("stripe_transactions")
        .select("*")
        .eq("id", stripe_transaction_id)
        .maybeSingle();
      tx = data;
    } else {
      const { data: existing } = await supabase
        .from("stripe_transactions")
        .select("*")
        .eq("payment_intent_id", payment_intent_id)
        .maybeSingle();
      tx = existing;
    }

    if (!tx) return NextResponse.json({ error: "Transazione non trovata" }, { status: 404 });

    // Se il PaymentIntent esiste già, controllane lo stato
    if (tx.payment_intent_id) {
      let pi;
      try {
        pi = await stripe.paymentIntents.retrieve(tx.payment_intent_id);
      } catch {
        return NextResponse.json({ state: "missing", error: "PaymentIntent non trovato" }, { status: 404 });
      }
      if (pi.status === "succeeded") {
        await supabase.from("stripe_transactions").update({ status: "succeeded", paid_at: new Date().toISOString() }).eq("id", tx.id);
        return NextResponse.json({ state: "succeeded" });
      }
      if (pi.status === "requires_capture") {
        await supabase.from("stripe_transactions").update({ status: "authorized" }).eq("id", tx.id);
        if (booking_id || pi.metadata?.booking_id) {
          await supabase.from("bookings").update({ deposit_status: "authorized" }).eq("id", booking_id || pi.metadata.booking_id);
        }
        return NextResponse.json({ state: "authorized" });
      }
      if (pi.status !== "requires_payment_method" && pi.status !== "requires_confirmation") {
        return NextResponse.json({ state: pi.status, error: "Pagamento non più disponibile" }, { status: 409 });
      }
      const paymentLink = tx.payment_link || `${origin}/stripe-pay/${tx.payment_intent_id}`;
      return NextResponse.json({ payment_link: paymentLink, payment_intent_id: tx.payment_intent_id, state: "open" });
    }

    // PaymentIntent NON ancora creato: nasce ORA, al click del cliente
    if (tx.status !== "pending") {
      return NextResponse.json({ state: tx.status, error: "Transazione non più in attesa" }, { status: 409 });
    }

    // Dati ospite aggiornati (contatto CRM collegato alla prenotazione, altrimenti booking)
    let guestName = tx.guest_name || "";
    let guestEmail = tx.guest_email || "";
    if (tx.booking_id) {
      const { data: bk } = await supabase
        .from("bookings")
        .select("guest_name, guest_email, contact_id")
        .eq("id", tx.booking_id)
        .maybeSingle();
      if (bk) {
        let contact: any = null;
        if ((bk as any).contact_id) {
          const { data: c } = await supabase
            .from("contacts")
            .select("first_name, last_name, email")
            .eq("id", (bk as any).contact_id)
            .maybeSingle();
          contact = c;
        }
        const contactName = contact ? `${contact.first_name || ""} ${contact.last_name || ""}`.trim() : "";
        guestName = contactName || bk.guest_name || guestName;
        guestEmail = contact?.email || bk.guest_email || guestEmail;
      }
    }

    const captureMethod = tx.capture_method === "manual" ? "manual" : "automatic";
    const pi = await stripe.paymentIntents.create({
      amount: Math.round(Number(tx.amount) * 100),
      currency: "eur",
      capture_method: captureMethod,
      description: tx.reason || "Pagamento",
      metadata: {
        organization_id: tx.organization_id || "",
        property_id: tx.property_id || "",
        booking_id: tx.booking_id || "",
        guest_name: guestName,
        guest_email: guestEmail,
        reason: tx.reason || "",
        stripe_tx_id: tx.id,
      },
      automatic_payment_methods: { enabled: true },
    });

    const paymentLink = `${origin}/stripe-pay/${pi.id}`;
    await supabase
      .from("stripe_transactions")
      .update({ payment_intent_id: pi.id, payment_link: paymentLink, guest_name: guestName || null, guest_email: guestEmail || null })
      .eq("id", tx.id);

    return NextResponse.json({ payment_link: paymentLink, payment_intent_id: pi.id, state: "open" });
  } catch (err: any) {
    console.error("[stripe/pay-single]", err);
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
