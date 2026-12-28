import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { stripe } from "@/utils/stripe/server";

const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!
);

export async function GET(req: NextRequest) {
  try {
    const bookingId = req.nextUrl.searchParams.get("booking_id");
    if (!bookingId) return NextResponse.json({ error: "booking_id richiesto" }, { status: 400 });

    const { data: booking } = await supabase
      .from("bookings")
      .select("property_id, deposit_status")
      .eq("id", bookingId)
      .single();

    if (!booking) return NextResponse.json({ error: "Prenotazione non trovata" }, { status: 404 });

    // Fallback progressivo: alcune colonne (payment_date, stripe_*) possono non esistere nel DB
    const pendingQuery = async () => {
      const base = () => supabase
        .from("cash_transactions")
        .select("id, reason, amount, payment_method, notes, created_at")
        .eq("booking_id", bookingId)
        .eq("status", "scheduled")
        .order("created_at", { ascending: true });
      const withPaymentDate = () => supabase
        .from("cash_transactions")
        .select("id, reason, amount, payment_method, notes, created_at, payment_date")
        .eq("booking_id", bookingId)
        .eq("status", "scheduled")
        .order("created_at", { ascending: true });
      const full = await supabase
        .from("cash_transactions")
        .select("id, reason, amount, payment_method, notes, created_at, payment_date, stripe_payment_intent_id, stripe_payment_link")
        .eq("booking_id", bookingId)
        .eq("status", "scheduled")
        .order("created_at", { ascending: true });
      if (!full.error) return full;
      const mid = await withPaymentDate();
      if (!mid.error) return mid;
      // Colonne Stripe/payment_date non ancora migrate: fallback senza collegamento
      return base();
    };

    const [pendingRes, stripeRes] = await Promise.all([
      pendingQuery(),
      // Transazioni Stripe create dal gestionale e collegate alla prenotazione (non ancora saldate).
      // Include anche le voci Stripe create dal gestionale SENZA PaymentIntent (nascerà al click
      // del cliente su "Autorizza"/"Paga").
      supabase
        .from("stripe_transactions")
        .select("id, payment_intent_id, reason, amount, status, payment_link, created_at, capture_method")
        .eq("booking_id", bookingId)
        .in("status", ["pending", "processing"])
        .order("created_at", { ascending: true }),
    ]);

    // Payments salvati da pay-pending: dal PaymentIntent leggiamo i metadata tx_ids e li escludiamo
    // dalla lista Stripe "singola" (sono già le voci Prima Nota in cash_transactions).
    // Inoltre validiamo ogni PI residuo su Stripe: se inesistente (account/ambiente cambiato) o annullato
    // o già pagato, non è più un pagamento in sospeso e non va mostrato al cliente.
    // IMPORTANTE: un 404 su /v1/payment_intents/:id può anche indicare modalità Stripe (test vs live)
    // diversa da quella del gestionale (env STRIPE_MODE): in quel caso NON cancelliamo la riga, la
    // mostriamo comunque con il suo link (così il cliente può ritentare quando l'ambiente è corretto).
    const stripeMode = (process.env.STRIPE_MODE || "").toLowerCase();
    const isModeMismatch = (e: any) => {
      const msg = (e?.message || "").toLowerCase();
      return msg.includes("test mode") || msg.includes("live mode");
    };
    const aggregatePiIds = new Set<string>();
    const invalidPiIds = new Set<string>();
    const succeededPiIds = new Set<string>();
    const staleRowIds: string[] = [];
    const stripeTxRows = ((stripeRes.data || []) as any[]).filter(
      (s: any) => s.payment_intent_id
    );
    const uniquePis = Array.from(new Set(stripeTxRows.map((s: any) => s.payment_intent_id)));
    await Promise.all(uniquePis.map(async (piId: string) => {
      try {
        const pi = await stripe.paymentIntents.retrieve(piId);
        if (pi.metadata?.tx_ids) aggregatePiIds.add(piId);
        if (pi.status === "succeeded") { succeededPiIds.add(piId); staleRowIds.push(piId); return; }
        if (pi.status === "canceled") { invalidPiIds.add(piId); staleRowIds.push(piId); return; }
      } catch (e: any) {
        // Se è un mismatch test/live non possiamo giudicare: lascia la voce visibile (non cancellare).
        if (isModeMismatch(e)) return;
        // 404 resource_missing: il PaymentIntent non esiste più su Stripe → voce non pagabile.
        // Attenzione: può anche essere lo stesso ID creato in un altro account/modalità:
        // in modo attivo (STRIPE_MODE=live|test) NON nascondere, mostra comunque la voce col link.
        if (e?.code === "resource_missing" || e?.statusCode === 404 || e?.raw?.statusCode === 404) {
          if (!stripeMode) {
            invalidPiIds.add(piId);
            staleRowIds.push(piId);
          }
        }
        // altri errori (rete, config): lascia la voce in sospeso per non nascondere pagamenti validi
      }
    }));
    if (staleRowIds.length > 0) {
      try {
        const nowIso = new Date().toISOString();
        await Promise.all(staleRowIds.map(async (piId: string) => {
          if (succeededPiIds.has(piId)) {
            await supabase.from("stripe_transactions").update({ status: "succeeded", paid_at: nowIso }).eq("payment_intent_id", piId).in("status", ["pending", "processing"]);
          } else {
            await supabase.from("stripe_transactions").update({ status: "cancelled" }).eq("payment_intent_id", piId).in("status", ["pending", "processing"]);
          }
        }));
      } catch { /* ignora: la filtrazione sotto basta comunque a non mostrarle */ }
    }

    // La cauzione (impegno / pre-autorizzazione) non è un pagamento: NON va nei "pagamenti da saldare"
    // e non deve bloccare il check-in. Viene gestita separatamente nel portale (sezione Cauzione).
    const isCautionStripe = (s: any) => s.reason === "Cauzione Danni";
    const allCashRows = (pendingRes.data || []) as any[];
    const stripeRows = ((stripeRes.data || []) as any[]).filter(
      (s: any) =>
        !(s.payment_intent_id && aggregatePiIds.has(s.payment_intent_id)) &&
        !(s.payment_intent_id && invalidPiIds.has(s.payment_intent_id)) &&
        !(s.payment_intent_id && succeededPiIds.has(s.payment_intent_id))
    );
    const due = allCashRows.filter(p => Number(p.amount) > 0 && p.reason !== "Cauzione Danni");

    // Una transazione Stripe già presente come voce Prima Nota (stessa booking, metodo Stripe,
    // importo e causale) non va mostrata due volte. Il matching per importo/causale copre anche il
    // caso in cui la colonna stripe_payment_intent_id non sia ancora stata migrata.
    // Match per importo+causale (vale anche per aggirato Stripe "singolo" e voci già collegate),
    // indipendentemente dal metodo di pagamento salvato sulla voce Prima Nota.
    const hasMatchingCashTx = (s: any) =>
      allCashRows.some((p: any) =>
        p.reason !== "Cauzione Danni" &&
        Math.abs(Number(p.amount || 0) - Number(s.amount || 0)) < 0.01 &&
        (!s.reason || p.reason === s.reason)
      );
    const linkedPiIds = new Set(allCashRows.map((p: any) => p.stripe_payment_intent_id).filter(Boolean));
    const stripeUnmatched = stripeRows.filter(
      (s: any) =>
        Number(s.amount) > 0 &&
        (!s.payment_intent_id || !linkedPiIds.has(s.payment_intent_id)) &&
        !hasMatchingCashTx(s)
    );
    const existingStripePayments = stripeUnmatched.filter((s: any) => !isCautionStripe(s));

    const payments = [
      ...due.map((p: any) => ({
        ...p,
        source: "cash_transaction" as const,
        stripe_payment_link: p.payment_method === "Stripe" ? (p.stripe_payment_link || null) : null,
        stripe_payment_intent_id: p.payment_method === "Stripe" ? (p.stripe_payment_intent_id || null) : null,
      })),
      ...existingStripePayments.map((s: any) => ({
        id: s.id,
        source: "stripe_transaction" as const,
        reason: s.reason || "Pagamento",
        amount: Number(s.amount),
        payment_method: "Stripe",
        capture_method: s.capture_method || null,
        notes: null,
        created_at: s.created_at,
        stripe_payment_link: s.payment_link || null,
        stripe_payment_intent_id: s.payment_intent_id || null,
        pending_creation: !s.payment_intent_id,
      })),
    ].sort((a: any, b: any) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime());

    const total = payments.reduce((sum: number, p: any) => sum + Number(p.amount), 0);

    // Cauzione Stripe pendente (impegno / pre-autorizzazione): info separata, NON è un pagamento.
    // Può esistere come:
    //  (a) riga stripe_transactions pending (la voce "preparata" dal gestionale, con o senza PaymentIntent)
    //  (b) voce Prima Nota "Cauzione Danni" Stripe (legacy) senza riga stripe_transactions associata
    // Va mostrata UNA sola volta: preferiamo la riga stripe_transactions (serve per creare il PI
    // al click con stripe_transaction_id); in mancanza usiamo la voce Prima Nota.
    //
    // Oltre a quanto sopra, se la cauzione è già stata chiusa (deposit_status authorized/captured/
    // released/cancelled) o non c'è più richiesta, non deve più restare in "da autorizzare":
    // se c'è una pre-autorizzazione attiva la mostriamo come authorized (impegno attivo);
    // se invece la cauzione è annullata/rilasciata la togliamo del tutto.
    const depositStatus = ((booking as any).deposit_status || "pending") as string;
    const depositClosed = ["authorized", "captured", "released", "cancelled"].includes(depositStatus);
    const depositDismissed = depositStatus === "released" || depositStatus === "cancelled";
    const depositAuthorized = depositStatus === "authorized" || depositStatus === "captured";

    const cautionStripeRows = stripeRows.filter(
      (s: any) => isCautionStripe(s) && Number(s.amount) > 0
    );
    const cautionFromStripeRows = cautionStripeRows.map((s: any) => ({
      id: s.id,
      source: "stripe_transaction" as const,
      reason: s.reason || "Cauzione Danni",
      amount: Number(s.amount),
      payment_method: "Stripe",
      capture_method: s.capture_method || "manual",
      notes: null,
      created_at: s.created_at,
      stripe_payment_link: s.payment_link || null,
      stripe_payment_intent_id: s.payment_intent_id || null,
      pending_creation: !s.payment_intent_id,
    }));
    // Se esiste già la riga stripe_transactions per la cauzione, la voce Prima Nota corrispondente
    // è la stessa cauzione: non la mostriamo come duplicato.
    const cashCautions = allCashRows.filter(
      (p: any) => p.reason === "Cauzione Danni" && p.payment_method === "Stripe" && Number(p.amount) > 0
    );
    const cautionCashUnlinked = cashCautions
      .filter((p: any) => {
        const dup = cautionFromStripeRows.some((s: any) =>
          (p.stripe_payment_intent_id && s.stripe_payment_intent_id === p.stripe_payment_intent_id) ||
          (Math.abs(Number(s.amount || 0) - Number(p.amount || 0)) < 0.01)
        );
        return !dup;
      })
      .map((p: any) => ({
        id: p.id,
        source: "cash_transaction" as const,
        reason: p.reason,
        amount: Number(p.amount),
        payment_method: "Stripe",
        capture_method: "manual",
        notes: p.notes || null,
        created_at: p.created_at,
        stripe_payment_link: p.stripe_payment_link || null,
        stripe_payment_intent_id: p.stripe_payment_intent_id || null,
        pending_creation: !p.stripe_payment_intent_id,
      }));

    // Applica lo stato della cauzione della booking:
    // - authorized/captured → la cauzione è chiusa, mostrala come impegno attivo (authorized: true)
    // - released/cancelled → la cauzione è annullata/rilasciata, non deve più comparire in "da autorizzare"
    // - pending → resta "da autorizzare" (autorizzato: false) come prima
    let cautionsOut = [...cautionFromStripeRows, ...cautionCashUnlinked];
    if (depositDismissed) {
      cautionsOut = [];
    } else if (depositAuthorized) {
      cautionsOut = cautionsOut.map((c: any) => ({ ...c, authorized: true }));
    }

    return NextResponse.json({ payments, total, cautions: cautionsOut });
  } catch (err: any) {
    console.error("[portal/pending-payments]", err);
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
