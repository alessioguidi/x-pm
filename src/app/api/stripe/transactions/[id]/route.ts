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

function getServiceClient() {
  return createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL || "",
    process.env.SUPABASE_SERVICE_ROLE_KEY || ""
  );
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

export async function DELETE(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const supabase = getAuthedClient(req);
  const orgId = await getOrgId(supabase);
  if (!orgId) return NextResponse.json({ error: "Non autorizzato" }, { status: 401 });

  const { data: tx } = await supabase
    .from("stripe_transactions")
    .select("id, payment_intent_id, booking_id, reason")
    .eq("id", id)
    .eq("organization_id", orgId)
    .single();

  if (!tx) return NextResponse.json({ error: "Transazione non trovata" }, { status: 404 });

  try {
    if (tx.payment_intent_id) {
      const pi = await stripe.paymentIntents.retrieve(tx.payment_intent_id);
      // Anche un impegno in pre-autorizzazione (requires_capture) va annullato:
      // altrimenti il blocco sulla carta resta attivo anche se la riga sparisce dal DB.
      // I PI già incassati (succeeded) non si annullano: lì serve un rimborso, non un cancel.
      const isOpen = pi.status === "requires_payment_method" || pi.status === "requires_confirmation" || pi.status === "processing";
      const isHold = pi.status === "requires_capture" && (tx.reason === "Cauzione Danni" || pi.capture_method === "manual");
      if (isOpen || isHold) {
        await stripe.paymentIntents.cancel(tx.payment_intent_id);
      }
    }
  } catch (e) {
    console.error("[stripe/transactions] cancel on delete failed", e);
    return NextResponse.json({ error: "Annullamento Stripe non riuscito: transazione non eliminata" }, { status: 502 });
  }

  // Se è una cauzione, la prenotazione torna "rilasciata" (niente più impegno attivo sul portale)
  if (tx.reason === "Cauzione Danni" && tx.booking_id) {
    await supabase.from("bookings").update({ deposit_status: "released" }).eq("id", tx.booking_id);
  }

  const { error } = await supabase.from("stripe_transactions").delete().eq("id", id).eq("organization_id", orgId);
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });

  return NextResponse.json({ success: true });
}

/**
 * PATCH
 * - Per aggiornare una transazione Stripe collegata a una voce di Prima Nota passa `pi:<payment_intent_id>`
 *   come id e body { description, amount, notes }.
 * - Altrimenti (id = stripe_transactions.id) aggiorna lo stato come prima.
 */
export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const supabase = getAuthedClient(req);
  const orgId = await getOrgId(supabase);
  if (!orgId) return NextResponse.json({ error: "Non autorizzato" }, { status: 401 });

  const body = await req.json();

  if (id.startsWith("pi:")) {
    const paymentIntentId = id.slice(3);
    const serviceSupabase = getServiceClient();

    const { data: tx } = await serviceSupabase
      .from("stripe_transactions")
      .select("id, payment_intent_id, status, amount, reason")
      .eq("payment_intent_id", paymentIntentId)
      .eq("organization_id", orgId)
      .maybeSingle();

    if (!tx) return NextResponse.json({ error: "Transazione non trovata" }, { status: 404 });

    const patch: any = {};
    const newAmount = Number(body.amount);
    if (Number.isFinite(newAmount) && newAmount > 0) patch.amount = newAmount;
    if (typeof body.description === "string" && body.description.trim()) patch.reason = body.description.trim();
    if (typeof body.notes === "string") patch.notes = body.notes || null;

    try {
      const pi = await stripe.paymentIntents.retrieve(paymentIntentId);
      const metadata: Record<string, string> = { ...(pi.metadata || {}) };
      if (patch.reason) metadata.reason = patch.reason;
      if (patch.notes !== undefined) metadata.notes = patch.notes || "";

      const piPatch: any = { metadata };
      if (patch.reason) piPatch.description = patch.reason;

      // L'importo è modificabile solo finché il PaymentIntent non è stato confermato/pagato
      if (patch.amount !== undefined && pi.status === "requires_payment_method") {
        piPatch.amount = Math.round(patch.amount * 100);
      }

      await stripe.paymentIntents.update(paymentIntentId, piPatch);
    } catch (e) {
      console.error("[stripe/transactions] update payment intent failed", e);
      return NextResponse.json({ error: "Aggiornamento Stripe non riuscito" }, { status: 502 });
    }

    if (Object.keys(patch).length > 0) {
      const { error } = await serviceSupabase.from("stripe_transactions").update(patch).eq("id", tx.id);
      if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    }

    return NextResponse.json({ success: true });
  }

  const { data: tx } = await supabase
    .from("stripe_transactions")
    .select("id, payment_intent_id, status")
    .eq("id", id)
    .eq("organization_id", orgId)
    .single();

  if (!tx) return NextResponse.json({ error: "Transazione non trovata" }, { status: 404 });

  const patch: any = { status: body.status };
  if (body.status === "succeeded" || body.status === "paid") {
    patch.status = "succeeded";
    patch.paid_at = new Date().toISOString();
  }

  const { error } = await supabase.from("stripe_transactions").update(patch).eq("id", id);
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });

  return NextResponse.json({ success: true });
}
