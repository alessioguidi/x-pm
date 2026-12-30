import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { createPreAuth, capturePreAuth, releasePreAuth } from "@/utils/stripe/server";

export async function POST(req: NextRequest) {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || "";
  const supabaseKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || "";
  const authHeader = req.headers.get("Authorization");
  if (!authHeader) return NextResponse.json({ error: "Token mancante" }, { status: 401 });

  const supabase = createClient(supabaseUrl, supabaseKey, {
    global: { headers: { Authorization: authHeader } }
  });

  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Non autorizzato" }, { status: 401 });

  try {
    const { action, booking_id, payment_intent_id } = await req.json();

    if (action === "create") {
      const { data: booking } = await supabase
        .from("bookings")
        .select("*, properties!inner(*)")
        .eq("id", booking_id)
        .single();
      const property = booking.properties || {};

      if (!booking) return NextResponse.json({ error: "Prenotazione non trovata" }, { status: 404 });

      const depositAmount = booking.properties.security_deposit || 0;
      if (depositAmount <= 0) return NextResponse.json({ error: "Cauzione non configurata" }, { status: 400 });

      const pi = await createPreAuth(depositAmount, "eur", {
        booking_id: booking.id,
        property_id: property.id,
        property_name: property.name,
      });

      await supabase.from("bookings").update({
        deposit_status: "pending",
        stripe_payment_intent_id: pi.id,
      }).eq("id", booking.id);

      const origin = req.headers.get("origin") || process.env.NEXT_PUBLIC_SITE_URL || "";
      await supabase.from("stripe_transactions").insert({
        organization_id: property.organization_id || booking.organization_id || null,
        property_id: property.id,
        booking_id: booking.id,
        payment_intent_id: pi.id,
        guest_name: booking.guest_name,
        guest_email: booking.guest_email,
        amount: depositAmount,
        reason: "Cauzione Danni",
        capture_method: "manual",
        status: "pending",
        payment_link: `${origin}/stripe-pay/${pi.id}`,
      });

      return NextResponse.json({ client_secret: pi.client_secret, payment_intent_id: pi.id });
    }

    if (action === "capture") {
      if (!payment_intent_id) return NextResponse.json({ error: "payment_intent_id richiesto" }, { status: 400 });
      const pi = await capturePreAuth(payment_intent_id);

      if (booking_id) {
        await supabase.from("bookings").update({ deposit_status: "captured" }).eq("id", booking_id);
      }
      // La cauzione incassata diventa un incasso reale: allinea transazione Stripe e voce Prima Nota
      await supabase.from("stripe_transactions").update({ status: "succeeded", paid_at: new Date().toISOString() }).eq("payment_intent_id", payment_intent_id);
      // Allinea la voce Prima Nota: per PI o, se creata da prenotazione (senza stripe_payment_intent_id), per booking
      await supabase.from("cash_transactions").update({ status: "confirmed" }).eq("reason", "Cauzione Danni").eq("status", "scheduled").eq("stripe_payment_intent_id", payment_intent_id);
      const { data: capTx } = await supabase
        .from("stripe_transactions")
        .select("booking_id")
        .eq("payment_intent_id", payment_intent_id)
        .maybeSingle();
      const capBookingId = booking_id || capTx?.booking_id;
      if (capBookingId) {
        await supabase
          .from("cash_transactions")
          .update({ status: "confirmed" })
          .eq("booking_id", capBookingId)
          .eq("reason", "Cauzione Danni")
          .eq("status", "scheduled")
          .eq("payment_method", "Stripe");
      }

      return NextResponse.json({ status: pi.status });
    }

    if (action === "release") {
      if (!payment_intent_id) return NextResponse.json({ error: "payment_intent_id richiesto" }, { status: 400 });
      const pi = await releasePreAuth(payment_intent_id);

      // Rilascio: cancella la voce Prima Nota della cauzione (nessun movimento di denaro).
      // La voce creata da prenotazione può non avere stripe_payment_intent_id valorizzato:
      // viene rimossa tramite booking_id (dallo stripe_transactions collegata o dal body).
      const { data: linkedTx } = await supabase
        .from("stripe_transactions")
        .select("booking_id")
        .eq("payment_intent_id", payment_intent_id)
        .maybeSingle();
      const linkedBookingId = booking_id || linkedTx?.booking_id;
      if (linkedBookingId) {
        await supabase.from("bookings").update({ deposit_status: "released" }).eq("id", linkedBookingId);
      }
      await supabase.from("stripe_transactions").update({ status: "cancelled" }).eq("payment_intent_id", payment_intent_id);
      if (linkedBookingId) {
        await supabase
          .from("cash_transactions")
          .delete()
          .eq("booking_id", linkedBookingId)
          .eq("reason", "Cauzione Danni")
          .eq("status", "scheduled")
          .eq("payment_method", "Stripe");
      }
      await supabase.from("cash_transactions").delete().eq("reason", "Cauzione Danni").eq("status", "scheduled").eq("stripe_payment_intent_id", payment_intent_id);

      return NextResponse.json({ status: pi.status });
    }

    return NextResponse.json({ error: "Azione non valida" }, { status: 400 });
  } catch (err: any) {
    console.error("[stripe/deposit]", err);
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
