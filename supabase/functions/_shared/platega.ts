import { PLANS, type Plan } from "./plans.ts";

/**
 * Platega (docs.platega.io) — оплата картой и СБП. Ключи только на сервере: X-MerchantId + X-Secret.
 * Разовый платёж создаётся без заданного метода — способ (СБП, карта, SberPay…) человек выбирает на их странице.
 * Подписка — автосписание по СБП: человек вводит почту и подтверждает её в банке, дальше списывает Platega.
 */
export const PLATEGA_BASE = "https://app.platega.io";

export type Checkout = { transactionId: string; url: string };

export interface Platega {
  /** Автоплатежи по СБП включает Platega по запросу; пока выключены, месяц продаётся разово на 30 дней. */
  readonly autopay: boolean;
  createPayment(p: {
    amountRub: number; description: string; orderId: string; returnUrl: string; failedUrl: string;
    tgId: number; userName: string;
  }): Promise<Checkout>;
  /** Подписка: transactionId в ответе — это id подписки. Ссылку надо открыть сразу: на согласие 30 минут. */
  createSubscription(p: { amountRub: number; description: string }): Promise<Checkout>;
  cancelSubscription(subscriptionId: string): Promise<void>;
}

export function plategaClient(merchantId: string, secret: string, fetchFn: typeof fetch = fetch, autopay = false): Platega {
  async function call(method: string, path: string, body?: unknown) {
    let res: Response;
    try {
      res = await fetchFn(`${PLATEGA_BASE}${path}`, {
        method,
        headers: {
          "X-MerchantId": merchantId,
          "X-Secret": secret,
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    } catch {
      throw new Error(`platega ${path}: network error`);
    }
    const json = await res.json().catch(() => null);
    // traceId нужен поддержке Platega, чтобы найти запрос
    if (!res.ok) throw new Error(`platega ${path}: ${res.status} ${json?.code ?? ""} ${json?.message ?? ""} trace=${json?.traceId ?? "-"}`);
    return json;
  }
  return {
    autopay,
    async createPayment(p) {
      const r = await call("POST", "/v2/transaction/process", {
        paymentDetails: { amount: p.amountRub, currency: "RUB" },
        description: p.description,
        return: p.returnUrl,
        failedUrl: p.failedUrl,
        payload: p.orderId,
        orderId: p.orderId,
        // антифрод Platega и доказательства по спорам: кто платил в нашей системе
        metadata: { userId: String(p.tgId), userName: p.userName },
      });
      if (typeof r?.transactionId !== "string" || typeof r?.url !== "string") throw new Error("platega: bad create response");
      return { transactionId: r.transactionId, url: r.url };
    },
    async createSubscription(p) {
      const r = await call("POST", "/transaction/process", {
        paymentMethod: 6,
        // interval 3 — месяц
        paymentDetails: { amount: p.amountRub, currency: "RUB", interval: 3, intervalCount: 1 },
        description: p.description,
      });
      if (typeof r?.transactionId !== "string" || typeof r?.redirect !== "string") throw new Error("platega: bad subscription response");
      return { transactionId: r.transactionId, url: r.redirect };
    },
    async cancelSubscription(id) {
      await call("POST", `/subscription/${encodeURIComponent(id)}/cancel`);
    },
  };
}

/** Без ключей оплаты картой нет — кнопки не показываем. */
export function plategaFromEnv(): Platega | undefined {
  const id = Deno.env.get("PLATEGA_MERCHANT_ID"), secret = Deno.env.get("PLATEGA_SECRET");
  // PLATEGA_AUTOPAY=on — когда Platega включит магазину СБП-подписки (без них отвечает 400 на paymentMethod 6)
  return id && secret ? plategaClient(id, secret, fetch, Deno.env.get("PLATEGA_AUTOPAY") === "on") : undefined;
}

/** Сравнение секретов за постоянное время. */
export function sameSecret(a: string | null, b: string): boolean {
  if (a === null) return false;
  const x = new TextEncoder().encode(a), y = new TextEncoder().encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < y.length; i++) diff |= (x[i] ?? 0) ^ y[i];
  return diff === 0;
}

/** Где хранится заказ: в базе через RPC. Отдельный тип — чтобы бот и API делили один сценарий. */
export interface OrderStore {
  createOrder(userId: string, plan: Plan, amountRub: number, kind: "payment" | "subscription"): Promise<string>;
  attach(orderId: string, plategaId: string): Promise<void>;
}

/** Месяц — подписка с автосписанием по СБП (если она включена); год и «навсегда» — всегда разовый платёж. */
export const usesAutopay = (platega: Platega, plan: Plan) => platega.autopay && plan === "month";

/**
 * Заказ → платёж или подписка в Platega → ссылка на оплату.
 * Разовый платёж колбэк найдёт по payload, даже если привязать id не вышло. У подписки payload нет —
 * без привязанного id её списания не к кому отнести, поэтому тут сбой привязки — ошибка.
 */
export async function startCheckout(
  store: OrderStore, platega: Platega,
  p: { userId: string; tgId: number; userName: string; plan: Plan; miniappUrl: string },
): Promise<string> {
  const amount = PLANS[p.plan].rub;
  const description = `B&T Planner ${PLANS[p.plan].title}`;
  if (usesAutopay(platega, p.plan)) {
    const orderId = await store.createOrder(p.userId, p.plan, amount, "subscription");
    const c = await platega.createSubscription({ amountRub: amount, description });
    await store.attach(orderId, c.transactionId);
    return c.url;
  }
  const orderId = await store.createOrder(p.userId, p.plan, amount, "payment");
  const base = p.miniappUrl.endsWith("/") ? p.miniappUrl : `${p.miniappUrl}/`;
  const c = await platega.createPayment({
    amountRub: amount,
    description,
    orderId,
    returnUrl: `${base}paid.html`,
    failedUrl: `${base}paid.html?failed=1`,
    tgId: p.tgId,
    userName: p.userName,
  });
  try {
    await store.attach(orderId, c.transactionId);
  } catch (e) {
    console.error("platega attach failed", orderId, e);
  }
  return c.url;
}
