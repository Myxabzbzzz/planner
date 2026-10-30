begin;
create extension if not exists pgtap with schema extensions;
select plan(25);

insert into public.users (id, tg_id, name, tz, is_allowed, pro_until) values
  ('00000000-0000-0000-0000-0000000aa001', 9801, 'A', 'Europe/Moscow', true, now() - interval '1 day'),
  ('00000000-0000-0000-0000-0000000aa002', 9802, 'B', 'Europe/Moscow', true, now() - interval '1 day');

-- ——— разовый платёж: год ———
create temp table o as
  select public.platega_order_create('00000000-0000-0000-0000-0000000aa001', 'year', 2090, 'payment') as id;
select public.platega_order_attach((select id from o), 'tx-1');

select is(public.platega_callback((select id::text from o), 'tx-1', null, 'CONFIRMED', 2090, 'RUB', null)->>'applied', 'true',
  'CONFIRMED with our amount turns Pro on');
select ok((select pro_until > now() + interval '364 days' from public.users where tg_id = 9801), 'a year of Pro');
select is((select provider || ':' || amount_rub || ':' || stars from public.payments where charge_id = 'platega:tx-1'),
  'platega:2090.00:0', 'payment is recorded in roubles, without stars');
select is(public.api_subscription('00000000-0000-0000-0000-0000000aa001')->>'status', 'pro', 'shows as paid Pro');

select is(public.platega_callback((select id::text from o), 'tx-1', null, 'CONFIRMED', 2090, 'RUB', null)->>'applied', 'false',
  'a repeated CONFIRMED adds nothing');
select is((select count(*)::int from public.payments where charge_id like 'platega:%'), 1, 'still one payment');

select throws_ok(format($$select public.platega_callback(%L, 'tx-other', null, 'CONFIRMED', 2090, 'RUB', null)$$, (select id from o)),
  'transaction mismatch', 'a callback for another transaction cannot reuse our order');

-- спор, снятие проверки, возврат
select is(public.platega_callback((select id::text from o), 'tx-1', null, 'DISPUTED', 2090, 'RUB', null)->>'status', 'disputed',
  'DISPUTED is recorded');
select is(public.platega_callback((select id::text from o), 'tx-1', null, 'CONFIRMED', 2090, 'RUB', null)->>'applied', 'false',
  'CONFIRMED after a lifted dispute does not pay twice');
select is((select status from public.platega_orders where id = (select id from o)), 'confirmed', 'back to confirmed');
select public.platega_callback((select id::text from o), 'tx-1', null, 'CHARGEBACKED', 2090, 'RUB', null);
select ok((select pro_until <= now() + interval '1 minute' from public.users where tg_id = 9801), 'chargeback takes the year back');
select is((select count(*)::int from public.payments where charge_id = 'platega:tx-1'), 0, 'and the payment is gone');
select is(public.platega_callback((select id::text from o), 'tx-1', null, 'CONFIRMED', 2090, 'RUB', null)->>'applied', 'false',
  'a late CONFIRMED after chargeback does not turn Pro back on');

-- ——— сумма не сошлась, неизвестный заказ, отмена ———
create temp table o2 as
  select public.platega_order_create('00000000-0000-0000-0000-0000000aa002', 'lifetime', 4190, 'payment') as id;
select is(public.platega_callback((select id::text from o2), 'tx-2', null, 'CONFIRMED', 100, 'RUB', null)->>'status', 'mismatch',
  'a smaller amount does not buy Founder');
select is(public.platega_callback('', 'nobody', null, 'CONFIRMED', 1, 'RUB', null), null, 'unknown payment is null');
create temp table o3 as
  select public.platega_order_create('00000000-0000-0000-0000-0000000aa002', 'year', 2090, 'payment') as id;
select is(public.platega_callback((select id::text from o3), 'tx-3', null, 'CANCELED', 2090, 'RUB', null)->>'status', 'canceled',
  'CANCELED closes a pending order');

-- ——— подписка: автоплатёж по СБП ———
create temp table s as
  select public.platega_order_create('00000000-0000-0000-0000-0000000aa002', 'month', 280, 'subscription') as id;
select public.platega_order_attach((select id from s), 'sub-1');
select is(public.platega_callback('', 'sub-1', null, 'SUBSCRIPTION_ACTIVATED', 280, 'RUB', null)->>'status', 'active',
  'subscription activated');
select is(public.platega_active_subscription('00000000-0000-0000-0000-0000000aa002'), 'sub-1', 'it is the active one');
select is(public.platega_callback('', 'ch-1', 'sub-1', 'CONFIRMED', 280, 'RUB', now() + interval '30 days')->>'applied', 'true',
  'the first charge (empty payload) is found by subscriptionId and turns Pro on');
select ok((select pro_until between now() + interval '30 days' and now() + interval '31 days 1 minute'
             from public.users where tg_id = 9802), 'Pro until the next charge plus a day');
select is((select is_recurring from public.payments where charge_id = 'platega:ch-1'), true, 'marked as recurring');
select is(public.api_subscription('00000000-0000-0000-0000-0000000aa002')->>'autorenew', 'true', 'autorenew is shown');

insert into public.inbox (user_id, source, text) values
  ('00000000-0000-0000-0000-0000000aa002', 'voice', 'x'), ('00000000-0000-0000-0000-0000000aa002', 'text', 'y'),
  ('00000000-0000-0000-0000-0000000aa002', 'text', 'z');
select is(public.platega_evidence((select id from public.platega_orders where transaction_id = 'ch-1'))->'usage_since_payment',
  '{"text": 2, "voice": 1}'::jsonb, 'evidence counts what the payer did after paying');

select public.platega_callback('', 'sub-1', 'sub-1', 'SUBSCRIPTION_CANCELLED', null, null, null);
select is(public.platega_callback('', 'sub-1', null, 'SUBSCRIPTION_ACTIVATED', 280, 'RUB', null)->>'status', 'cancelled',
  'a cancelled subscription does not come back');
select is(public.api_subscription('00000000-0000-0000-0000-0000000aa002')->>'autorenew', 'false', 'autorenew is off');

select * from finish();
rollback;
