import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { stripe } from "@/utils/stripe/server";
import { confirmBookingFromDeposit } from "@/utils/confirmBookingDeposit";

const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!
);

export async function POST(req: NextRequest) {
  try {
    const { payment_intent_id } = await req.json();
    if (!payment_intent_id) return NextResponse.json({ error: "payment_intent_id richiesto" }, { status: 400 });

    const pi = await stripe.paymentIntents.retrieve(payment_intent_id);

    const statusMap: Record<string, string> = {
      requires_payment_method: "pending",
      requires_confirmation: "pending",
      processing: "processing",
      requires_capture: "authorized",
      succeeded: "succeeded",
      canceled: "cancelled",
    };

    const newStatus = statusMap[pi.status] || pi.status;
    const patch: any = {};
    if (pi.status === "succeeded") patch.paid_at = new Date().toISOString();
    // Una cauzione in pre-autorizzazione NON va mai segnata "cancelled" al solo giro di confirm:
    // il "canceled" di Stripe può essere un errore/ambiente e cancellerebbe la voce. Per le cauzioni
    // (capture_method manual) scriviamo solo se autorizzata/pagata; per il resto aggiorniamo lo stato.
    const isManualCapture = pi.capture_method === "manual";
    if (pi.status === "canceled" && isManualCapture) {
      // non scrivere cancelled per una cauzione
    } else {
      patch.status = newStatus;
    }
    const doUpdate = Object.keys(patch).length > 0;

    let data: any = null;
    let error: any = null;
    if (doUpdate) {
      const res = await supabase
        .from("stripe_transactions")
        .update(patch)
        .eq("payment_intent_id", payment_intent_id)
        .select()
        .maybeSingle();
      data = res.data;
      error = res.error;
    } else {
      const res = await supabase
        .from("stripe_transactions")
        .select("*")
        .eq("payment_intent_id", payment_intent_id)
        .maybeSingle();
      data = res.data;
      error = res.error;
    }

    if (error) {
      console.error("[stripe/transactions/confirm]", error);
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    // Cauzione = impegno (pre-autorizzazione): autorizzata = trattenuta sulla carta, nessun addebito.
    // La voce Prima Nota resta "scheduled" (trattenuta aperta, da rilasciare/incassare a fine soggiorno):
    // aggiorna solo lo stato cauzione della prenotazione.
    if (pi.status === "requires_capture" && (pi.metadata?.reason === "Cauzione Danni" || data?.capture_method === "manual")) {
      const { data: linkedDeposit } = await supabase
        .from("cash_transactions")
        .select("id, booking_id")
        .eq("stripe_payment_intent_id", payment_intent_id)
        .eq("status", "scheduled")
        .maybeSingle();
      const bookingId = linkedDeposit?.booking_id || pi.metadata?.booking_id;
      if (bookingId) {
        await supabase.from("bookings").update({ deposit_status: "authorized" }).eq("id", bookingId);
      }
    }

    // Pagamento riuscito di una transazione Stripe collegata a una voce di Prima Nota (creata dal gestionale):
    // marca la voce come incassata e conferma la prenotazione se era una Caparra
    if (pi.status === "succeeded" && !pi.metadata?.tx_ids) {
      const { data: linkedTx } = await supabase
        .from("cash_transactions")
        .select("id, reason, booking_id")
        .eq("stripe_payment_intent_id", payment_intent_id)
        .eq("status", "scheduled")
        .maybeSingle();
      if (linkedTx) {
        await supabase.from("cash_transactions").update({ status: "confirmed" }).eq("id", linkedTx.id);
        if (linkedTx.reason === "Caparra" && (linkedTx.booking_id || pi.metadata?.booking_id)) {
          await confirmBookingFromDeposit(linkedTx.booking_id || pi.metadata.booking_id, req.headers.get("origin") || undefined);
        }
      }
    }

    // Pagamento riuscito: registra come incassati i movimenti di Prima Nota inclusi nel pagamento online
    // (per il pagamento aggregato "Paga" i tx_ids sono nei metadata del PaymentIntent; per le voci Stripe
    // create dal gestionale la voce Prima Nota è collegata tramite stripe_payment_intent_id).
    if (pi.status === "succeeded") {
      const ids = (pi.metadata?.tx_ids || "").split(",").filter(Boolean);
      const idsToConfirm = new Set<string>(ids);
      const { data: byPi, error: byPiErr } = await supabase
        .from("cash_transactions")
        .select("id, reason, booking_id")
        .eq("stripe_payment_intent_id", payment_intent_id)
        .eq("status", "scheduled");
      if (byPiErr) {
        console.error("[stripe/transactions/confirm] lookup linked tx failed", byPiErr);
      } else if (byPi?.length) {
        byPi.forEach((t: any) => idsToConfirm.add(t.id));
      } else {
        // Fallback per voci create con link Stripe (nessun collegamento diretto al PI): stessa booking,
        // metodologia Stripe, stesso importo e causale
        const bookingId = pi.metadata?.booking_id;
        const amount = pi.amount / 100;
        if (bookingId) {
          const { data: candidates } = await supabase
            .from("cash_transactions")
            .select("id, reason, amount, payment_method, booking_id")
            .eq("booking_id", bookingId)
            .eq("status", "scheduled")
            .eq("payment_method", "Stripe");
          const match = (candidates || []).find((t: any) =>
            Math.abs(Number(t.amount) - amount) < 0.01 &&
            (!pi.metadata?.reason || t.reason === pi.metadata.reason)
          );
          if (match) idsToConfirm.add(match.id);
        }
      }

      if (idsToConfirm.size > 0) {
        const idList = Array.from(idsToConfirm);
        const { error: ctError } = await supabase
          .from("cash_transactions")
          .update({ status: "confirmed" })
          .in("id", idList)
          .eq("status", "scheduled");
        if (ctError) console.error("[stripe/transactions/confirm] cash_transactions update failed", ctError);

        // Se tra i movimenti pagati c'è la Caparra, conferma la prenotazione ed invia email
        const { data: paidTxs } = await supabase
          .from("cash_transactions")
          .select("reason, booking_id, payment_method")
          .in("id", idList);
        const caparra = (paidTxs || []).find((tx: any) => tx.reason === "Caparra");
        if (caparra) {
          const bId = caparra.booking_id || pi.metadata?.booking_id;
          if (bId) await confirmBookingFromDeposit(bId, req.headers.get("origin") || undefined);
        }
      }
    }

    return NextResponse.json({ success: true, status: newStatus, transaction: data || null });
  } catch (err: any) {
    console.error("[stripe/transactions/confirm]", err);
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
