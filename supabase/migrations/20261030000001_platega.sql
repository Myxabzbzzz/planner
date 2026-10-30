-- Оплата через Platega (platega.io) — рядом со звёздами Telegram.
-- Год и «навсегда» — разовый платёж: человек сам выбирает карту, СБП или SberPay на странице Platega.
-- Месяц — подписка с автосписанием по СБП (картой Platega автосписания не умеет).
--
-- platega_orders хранит и то и другое:
--   kind = 'payment'      — один платёж (разовый или очередное списание подписки), transaction_id — его id;
--   kind = 'subscription' — сама подписка, subscription_id — её id; Pro она не даёт, Pro дают её списания.
-- id разового заказа уходит в Platega как payload и возвращается в колбэке. У списаний подписки payload
-- пустой — их узнаём по subscriptionId и заводим строку-платёж на каждое списание.
-- Pro включает только CONFIRMED (через apply_payment, как у звёзд).

-- В payments теперь и рубли: у оплаты через Platega звёзд нет.
alter table public.payments drop constraint payments_stars_check;
alter table public.payments add constraint payments_stars_check check (stars >= 0);
alter table public.payments
  add column provider text not null default 'stars' check (provider in ('stars', 'platega')),
  add column amount_rub numeric(12, 2);

create table public.platega_orders (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.users(id) on delete cascade,
  kind text not null default 'payment' check (kind in ('payment', 'subscription')),
  plan text not null check (plan in ('month', 'year', 'lifetime')),
  amount_rub numeric(12, 2) not null check (amount_rub > 0),
  -- id платежа в Platega; null, пока Platega не ответила на создание (и всегда у строки-подписки)
  transaction_id text unique,
  -- id подписки: у строки-подписки и у каждого её списания
  subscription_id text,
  status text not null default 'pending' check (status in (
    'pending', 'confirmed', 'canceled', 'disputed', 'partially_refunded', 'chargebacked', 'mismatch',  -- платёж
    'active', 'past_due', 'cancelled', 'failed')),                                                     -- подписка
  -- момент, когда Pro включён; не null — платёж уже зачислен, повторный CONFIRMED ничего не добавит
  confirmed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table public.platega_orders enable row level security;
create index platega_orders_user_idx on public.platega_orders (user_id, created_at);
create unique index platega_orders_subscription_idx on public.platega_orders (subscription_id) where kind = 'subscription';

create function public.platega_order_create(p_user uuid, p_plan text, p_amount numeric, p_kind text) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_id uuid;
begin
  if p_plan is null or p_plan not in ('month', 'year', 'lifetime') then raise exception 'bad plan'; end if;
  if p_amount is null or p_amount <= 0 then raise exception 'bad amount'; end if;
  if p_kind is null or p_kind not in ('payment', 'subscription') then raise exception 'bad kind'; end if;
  insert into public.platega_orders (user_id, plan, amount_rub, kind) values (p_user, p_plan, p_amount, p_kind)
  returning id into v_id;
  return v_id;
end $$;

-- Ответ Platega на создание: id платежа или id подписки — смотря что за заказ.
create function public.platega_order_attach(p_order uuid, p_id text) returns void
language sql security definer set search_path = public as $$
  update public.platega_orders
     set transaction_id = case when kind = 'payment' then p_id else transaction_id end,
         subscription_id = case when kind = 'subscription' then p_id else subscription_id end,
         updated_at = now()
   where id = p_order and transaction_id is null and subscription_id is null;
$$;

-- Действующая подписка (автосписания идут или ждут повтора); null — нет.
create function public.platega_active_subscription(p_user uuid) returns text
language sql stable security definer set search_path = public as $$
  select subscription_id from public.platega_orders
   where user_id = p_user and kind = 'subscription' and status in ('active', 'past_due')
   order by created_at desc limit 1;
$$;

-- Колбэк от Platega. Повторы и любой порядок — норма (так пишет их документация), поэтому всё
-- решает текущее состояние заказа, а не очерёдность колбэков.
-- p_order — payload (наш id заказа или пусто), p_id — id платежа, а у статусов подписки — id подписки.
-- Ответ: null — заказа нет; иначе {order_id, kind, applied, status, previous, tg_id, plan}.
create function public.platega_callback(p_order text, p_id text, p_subscription text, p_status text,
                                        p_amount numeric, p_currency text, p_next_charge timestamptz)
returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  o public.platega_orders%rowtype;
  s public.platega_orders%rowtype;
  v_tg bigint;
  v_prev text;
  v_applied boolean := false;
begin
  if p_status like 'SUBSCRIPTION\_%' then
    if p_status not in ('SUBSCRIPTION_ACTIVATED', 'SUBSCRIPTION_PAST_DUE', 'SUBSCRIPTION_CANCELLED', 'SUBSCRIPTION_FAILED') then
      raise exception 'bad status %', p_status;
    end if;
    select * into o from public.platega_orders
     where kind = 'subscription' and subscription_id = coalesce(p_subscription, p_id) for update;
    if not found then return null; end if;
    v_prev := o.status;
    -- отменённая и неудавшаяся подписки назад не оживают
    if o.status not in ('cancelled', 'failed') then
      update public.platega_orders set status = case p_status
          when 'SUBSCRIPTION_ACTIVATED' then 'active'
          when 'SUBSCRIPTION_PAST_DUE' then 'past_due'
          when 'SUBSCRIPTION_CANCELLED' then 'cancelled'
          when 'SUBSCRIPTION_FAILED' then 'failed'
          else 'failed' end,
        updated_at = now()
       where id = o.id;
    end if;
  else
    if p_order ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
      select * into o from public.platega_orders where id = p_order::uuid and kind = 'payment' for update;
    end if;
    if o.id is null then
      select * into o from public.platega_orders where transaction_id = p_id and kind = 'payment' for update;
    end if;
    -- первое известие об очередном списании подписки: заводим под него строку-платёж
    if o.id is null and p_subscription is not null and p_status = 'CONFIRMED' then
      select * into s from public.platega_orders
       where kind = 'subscription' and subscription_id = p_subscription for update;
      if found then
        insert into public.platega_orders (user_id, kind, plan, amount_rub, transaction_id, subscription_id)
        values (s.user_id, 'payment', s.plan, s.amount_rub, p_id, p_subscription)
        returning * into o;
        -- списание прошло — значит, подписка живая, даже если ACTIVATED ещё не дошёл
        if s.status in ('pending', 'past_due') then
          update public.platega_orders set status = 'active', updated_at = now() where id = s.id;
        end if;
      end if;
    end if;
    if o.id is null then return null; end if;
    -- payload без нашего ключа не подделать, но транзакция обязана быть той же, что мы создали
    if o.transaction_id is not null and o.transaction_id <> p_id then raise exception 'transaction mismatch'; end if;
    v_prev := o.status;

    if p_status = 'CONFIRMED' then
      if o.status = 'chargebacked' then
        null;  -- деньги уже вернули через банк — поздний CONFIRMED Pro не включает
      elsif o.confirmed_at is not null then
        -- повтор или снятие проверки (DISPUTED → CONFIRMED): деньги остались у нас, второй раз не зачисляем
        update public.platega_orders set status = 'confirmed', updated_at = now() where id = o.id;
      -- сумма может прийти больше нашей, если комиссию платит плательщик; меньше — нет
      elsif upper(coalesce(p_currency, '')) <> 'RUB' or p_amount is null or p_amount < o.amount_rub then
        update public.platega_orders set status = 'mismatch', transaction_id = p_id, updated_at = now() where id = o.id;
      else
        -- у списания подписки Pro до следующего списания и ещё сутки — на случай задержки у банка
        v_applied := public.apply_payment(o.user_id, 'platega:' || p_id, o.plan, 0,
                                          case when o.subscription_id is not null then p_next_charge + interval '1 day' end,
                                          o.subscription_id is not null);
        update public.payments set provider = 'platega', amount_rub = o.amount_rub where charge_id = 'platega:' || p_id;
        update public.platega_orders
           set status = 'confirmed', transaction_id = p_id, confirmed_at = now(), updated_at = now()
         where id = o.id;
      end if;
    elsif p_status = 'CANCELED' then
      -- отмена после зачисления — не наш сценарий: деньги возвращаются только через CHARGEBACKED
      if o.confirmed_at is null and o.status = 'pending' then
        update public.platega_orders set status = 'canceled', transaction_id = p_id, updated_at = now() where id = o.id;
      end if;
    elsif p_status in ('DISPUTED', 'PARTIALLY_REFUNDED') then
      if o.status <> 'chargebacked' then
        update public.platega_orders set status = lower(p_status), updated_at = now() where id = o.id;
      end if;
    elsif p_status = 'CHARGEBACKED' then
      if o.status <> 'chargebacked' then
        -- деньги вернули: снимаем ровно тот срок, что дала эта оплата, но не раньше «сейчас»
        if o.confirmed_at is not null then
          update public.users
             set pro_until = case
                   when o.plan = 'lifetime' then now()
                   else greatest(now(), pro_until - case o.plan when 'year' then interval '365 days' else interval '30 days' end)
                 end
           where id = o.user_id;
          -- место Founder освобождается, а «платил ли» в api_subscription считается без этой оплаты
          delete from public.payments where charge_id = 'platega:' || p_id;
        end if;
        update public.platega_orders set status = 'chargebacked', updated_at = now() where id = o.id;
      end if;
    else
      raise exception 'bad status %', p_status;
    end if;
  end if;

  select tg_id into v_tg from public.users where id = o.user_id;
  return jsonb_build_object('order_id', o.id, 'kind', o.kind, 'applied', v_applied,
                            'status', (select status from public.platega_orders where id = o.id),
                            'previous', v_prev, 'tg_id', v_tg, 'plan', o.plan,
                            -- как в api_subscription: местное время, null у «навсегда»
                            'pro_until', (select case when pro_until is null or pro_until = 'infinity' then null
                                                      else to_char(pro_until at time zone tz, 'YYYY-MM-DD"T"HH24:MI') end
                                            from public.users where id = o.user_id));
end $$;

-- Доказательства для ответа на спор (памятка Platega): кто платил, когда, что купил и чем пользовался.
-- Скриншот «бот выдал подписку» доказательством не считается — нужны логи использования, они здесь.
-- Если человек удалил аккаунт, заказы удаляются вместе с ним — тогда доказательства только в выгрузке Platega.
create function public.platega_evidence(p_order uuid) returns jsonb
language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'order_id', o.id,
    'transaction_id', o.transaction_id,
    'subscription_id', o.subscription_id,
    'plan', o.plan,
    'amount_rub', o.amount_rub,
    'status', o.status,
    'created_at', o.created_at,
    'confirmed_at', o.confirmed_at,
    'tg_id', u.tg_id,
    'tg_username', u.tg_username,
    'name', u.name,
    'registered_at', u.created_at,
    'terms_accepted_at', u.terms_accepted_at,
    'terms_version', u.terms_version,
    'pro_until', u.pro_until,
    -- сообщения боту и записи из мини-аппа после оплаты — по источникам
    'usage_since_payment', coalesce((
      select jsonb_object_agg(source, n) from (
        select i.source, count(*) as n from public.inbox i
         where i.user_id = o.user_id and i.created_at >= coalesce(o.confirmed_at, o.created_at)
         group by i.source) s), '{}'::jsonb),
    'last_activity_at', (select max(created_at) from public.inbox where user_id = o.user_id))
    from public.platega_orders o join public.users u on u.id = o.user_id
   where o.id = p_order;
$$;

-- + autorenew: есть ли действующая подписка Platega — чтобы показать «отключить автопродление».
create or replace function public.api_subscription(p_user uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  u public.users%rowtype;
  v_used int;
  v_paid boolean;
begin
  select * into u from public.users where id = p_user;
  if not found then return null; end if;
  select count(*) into v_used from public.rate_events
   where user_id = p_user and action = 'ai'
     and at >= (date_trunc('day', now() at time zone u.tz) at time zone u.tz);
  v_paid := exists (select 1 from public.payments where user_id = p_user);
  return jsonb_build_object(
    'status', case
      when u.pro_until = 'infinity' then 'lifetime'
      when u.pro_until > now() and v_paid then 'pro'
      when u.pro_until > now() then 'trial'
      else 'free' end,
    'pro_until', case when u.pro_until is null or u.pro_until = 'infinity' then null
                      else to_char(u.pro_until at time zone u.tz, 'YYYY-MM-DD"T"HH24:MI') end,
    'ai_left', case when u.pro_until > now() then null else greatest(3 - v_used, 0) end,
    'ai_per_day', 3,
    -- считаем людей, а не платежи: повторная покупка тем же человеком места не занимает
    'founder_sold', (select count(distinct user_id) from public.payments where plan = 'lifetime'),
    'autorenew', public.platega_active_subscription(p_user) is not null);
end $$;

revoke execute on function public.platega_order_create(uuid, text, numeric, text),
  public.platega_order_attach(uuid, text),
  public.platega_active_subscription(uuid),
  public.platega_callback(text, text, text, text, numeric, text, timestamptz),
  public.platega_evidence(uuid)
  from public, anon, authenticated;
