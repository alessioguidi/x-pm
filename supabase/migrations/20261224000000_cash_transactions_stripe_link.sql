-- Collegamento tra voci Prima Nota (cash_transactions) e transazioni Stripe (payment_intent_id / link di pagamento)
alter table "public"."cash_transactions"
  add column if not exists "stripe_payment_intent_id" text,
  add column if not exists "stripe_payment_link" text;

-- Indice per velocizzare il lookup per PaymentIntent (portal pending-payments, confirm, retry webhook)
create index if not exists "cash_transactions_stripe_payment_intent_id_idx"
  on "public"."cash_transactions" ("stripe_payment_intent_id")
  where "stripe_payment_intent_id" is not null;

-- Backfill: collega le voci Prima Nota gia' esistenti alle relative transazioni Stripe
-- (stessa prenotazione, stesso importo, stessa causale, entrambe pendenti e senza link)
update "public"."cash_transactions" ct
set
  stripe_payment_intent_id = st.payment_intent_id,
  stripe_payment_link = st.payment_link
from "public"."stripe_transactions" st
where ct.stripe_payment_intent_id is null
  and ct.booking_id = st.booking_id
  and ct.payment_method = 'Stripe'
  and ct.status = 'scheduled'
  and st.status in ('pending', 'processing')
  and st.payment_intent_id is not null
  and abs(coalesce(ct.amount, 0) - coalesce(st.amount, 0)) < 0.01
  and (st.reason is null or ct.reason = st.reason);
