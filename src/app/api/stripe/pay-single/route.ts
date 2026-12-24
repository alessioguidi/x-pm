import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { stripe } from "@/utils/stripe/server";

const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!
);

/**
 * POST { payment_intent_id }
 * Restituisce il link di pagamento per una transazione Stripe collegata a una voce di Prima Nota
 * (creata dal gestionale con tipo pagamento "Stripe"). Se il PaymentIntent non è più pagabile,
 * lo segnala al chiamante tramite `state`.
 */
export async function POST(req: NextRequest) {
  try {
    const { payment_intent_id } = await req.json();
    if (!payment_intent_id) return NextResponse.json({ error: "payment_intent_id richiesto" }, { status: 400 });

    const { data: tx } = await supabase
      .from("stripe_transactions")
      .select("payment_intent_id, amount, payment_link, status, reason, guest_name, guest_email")
      .eq("payment_intent_id", payment_intent_id)
      .maybeSingle();

    if (!tx) return NextResponse.json({ error: "Transazione non trovata" }, { status: 404 });

    let pi;
    try {
      pi = await stripe.paymentIntents.retrieve(payment_intent_id);
    } catch {
      return NextResponse.json({ error: "PaymentIntent non trovato" }, { status: 404 });
    }

    if (pi.status === "succeeded") {
      return NextResponse.json({ state: "succeeded" });
    }
    if (pi.status !== "requires_payment_method" && pi.status !== "requires_confirmation") {
      return NextResponse.json({ state: pi.status, error: "Pagamento non più disponibile" }, { status: 409 });
    }

    // Il pagamento singolo può portare solo il proprio metadata (tx_ids della voce collegata)
    const txRow = await supabase
      .from("cash_transactions")
      .select("id")
      .eq("stripe_payment_intent_id", payment_intent_id)
      .maybeSingle();

    const metadata: Record<string, string> = { ...(pi.metadata || {}) };
    if (txRow?.data?.id && !metadata.tx_ids) metadata.tx_ids = txRow.data.id;
    if (Object.keys(metadata).length !== Object.keys(pi.metadata || {}).length) {
      await stripe.paymentIntents.update(payment_intent_id, { metadata });
    }

    const origin = req.headers.get("origin") || process.env.NEXT_PUBLIC_SITE_URL || "";
    const paymentLink = tx.payment_link || `${origin}/stripe-pay/${payment_intent_id}`;

    return NextResponse.json({ payment_link: paymentLink, payment_intent_id, state: "open" });
  } catch (err: any) {
    console.error("[stripe/pay-single]", err);
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
