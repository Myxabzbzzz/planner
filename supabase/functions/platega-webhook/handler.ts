import { sameSecret } from "../_shared/platega.ts";
import { PLANS, type Plan } from "../_shared/plans.ts";
import type { Tg } from "../_shared/telegram.ts";

/** Ответ platega_callback; null — заказа с таким id у нас нет. */
export type CallbackResult = {
  order_id: string;
  kind: "payment" | "subscription";
  applied: boolean;
  status: string;
  previous: string | null;
  tg_id: number;
  plan: Plan;
  pro_until: string | null;
};

export type Callback = {
  order: string; id: string; subscription: string | null; status: string;
  amount: number | null; currency: string | null; nextCharge: string | null;
};

export interface WebhookDb {
  callback(c: Callback): Promise<CallbackResult | null>;
  evidence(orderId: string): Promise<Record<string, unknown> | null>;
}

export type WebhookDeps = {
  merchantId: string;
  secret: string;
  db: WebhookDb;
  tg: Tg;
  adminTgId: number;
};

const STATUSES = [
  "CONFIRMED", "CANCELED", "CHARGEBACKED", "PARTIALLY_REFUNDED", "DISPUTED",
  "SUBSCRIPTION_ACTIVATED", "SUBSCRIPTION_PAST_DUE", "SUBSCRIPTION_CANCELLED", "SUBSCRIPTION_FAILED",
];

const fmtDay = (local: string | null) => (local ? local.slice(0, 10).split("-").reverse().join(".") : "");
const fmtTime = (iso: unknown) => (typeof iso === "string" ? `${iso.slice(0, 16).replace("T", " ")} UTC` : "—");
const rub = (n: unknown) => `${Number(n).toLocaleString("ru-RU").replace(/\s/g, " ")} ₽`;

/** Что сказать покупателю; null — молчим. */
function userText(r: CallbackResult, status: string): string | null {
  if (status === "CONFIRMED" && r.applied) {
    return r.plan === "lifetime"
      ? "⭐ Pro активен навсегда. Спасибо, что поддержал проект!"
      : `⭐ Pro активен до ${fmtDay(r.pro_until)}. Спасибо!`;
  }
  if (r.previous === r.status) return null;  // повтор того же колбэка
  if (status === "SUBSCRIPTION_CANCELLED") {
    return `Автопродление Pro отключено.${r.pro_until ? ` Pro работает до ${fmtDay(r.pro_until)}.` : ""} Продлить — /pro`;
  }
  if (status === "SUBSCRIPTION_PAST_DUE") {
    return "Не получилось списать оплату за месяц Pro по СБП. Проверь, хватает ли денег на счёте, — или оформи заново в /pro.";
  }
  if (status === "SUBSCRIPTION_FAILED") {
    return "Автоплатёж по СБП не подключился — банк не подтвердил согласие. Попробуй ещё раз: /pro";
  }
  return null;
}

/** Что сказать владельцу: спор, возврат, сумма не сошлась. */
function adminText(r: CallbackResult, status: string, ev: Record<string, unknown> | null): string | null {
  if (r.previous === r.status) return null;
  const head = status === "DISPUTED"
    ? "⚠️ Спор по платежу Platega (DISPUTED). Деньги заморожены до решения."
    : status === "CHARGEBACKED"
    ? "↩️ Платёж Platega возвращён покупателю (CHARGEBACKED). Pro за него снят."
    : status === "PARTIALLY_REFUNDED"
    ? "↩️ Частичный возврат по платежу Platega. Pro не трогал — реши сам."
    : r.status === "mismatch"
    ? "❗ Platega: сумма или валюта не совпали с заказом — Pro не включён. Проверь в кабинете."
    : null;
  if (!head) return null;
  const lines = [head, ""];
  if (ev) {
    const usage = Object.entries((ev.usage_since_payment ?? {}) as Record<string, number>)
      .map(([k, n]) => `${k} ${n}`).join(", ") || "нет";
    lines.push(
      `Заказ: ${ev.order_id}`,
      `Транзакция: ${ev.transaction_id ?? "—"}${ev.subscription_id ? ` (подписка ${ev.subscription_id})` : ""}`,
      `Тариф: ${PLANS[ev.plan as Plan]?.title ?? ev.plan}, ${rub(ev.amount_rub)}`,
      `Создан: ${fmtTime(ev.created_at)}, оплачен и Pro выдан: ${fmtTime(ev.confirmed_at)}`,
      `Покупатель: ${ev.tg_username ? `@${ev.tg_username}` : "без ника"}, tg id ${ev.tg_id}, имя «${ev.name ?? ""}»`,
      `Зарегистрирован: ${fmtTime(ev.registered_at)}; соглашение принято: ${fmtTime(ev.terms_accepted_at)} (${ev.terms_version ?? "—"})`,
      `Пользование после оплаты (сообщения по источникам): ${usage}`,
      `Последняя активность: ${fmtTime(ev.last_activity_at)}`,
    );
  } else {
    lines.push(`Заказ: ${r.order_id}`);
  }
  if (status === "DISPUTED") {
    lines.push("", "Не возвращай деньги сам — ответь на спор в кабинете Platega до дедлайна. " +
      "Приложи эти данные: скриншот «бот выдал подписку» доказательством не считается, логи использования — да.");
  }
  return lines.join("\n");
}

const text = (status: number, body: string) => new Response(body, { status });

// deno-lint-ignore no-explicit-any
function parse(b: any): Callback | null {
  if (!b || typeof b.id !== "string" || typeof b.status !== "string" || !STATUSES.includes(b.status)) return null;
  return {
    order: typeof b.payload === "string" ? b.payload : "",
    id: b.id,
    subscription: typeof b.subscriptionId === "string" ? b.subscriptionId : null,
    status: b.status,
    amount: typeof b.amount === "number" ? b.amount : null,
    currency: typeof b.currency === "string" ? b.currency : null,
    nextCharge: typeof b.nextChargeAt === "string" ? b.nextChargeAt : null,
  };
}

/**
 * Колбэк Platega. Подлинность — по нашим же X-MerchantId и X-Secret в заголовках (так у Platega).
 * 200 — принято (и для незнакомых заказов: повтор не поможет). 500 — сбой базы: Platega повторит
 * через 5, 10 и 15 минут, а потом колбэк можно переотправить из кабинета.
 */
export async function handleWebhook(req: Request, d: WebhookDeps): Promise<Response> {
  if (req.method !== "POST") return text(405, "method");
  if (!sameSecret(req.headers.get("x-merchantid"), d.merchantId) || !sameSecret(req.headers.get("x-secret"), d.secret)) {
    return text(403, "forbidden");
  }
  const cb = parse(await req.json().catch(() => null));
  if (!cb) return text(400, "bad body");

  let r: CallbackResult | null;
  try {
    r = await d.db.callback(cb);
  } catch (e) {
    console.error("platega callback failed", cb.status, cb.id, e);
    return text(500, "retry");
  }
  if (!r) {
    console.error("platega callback for unknown order", cb.status, cb.id, cb.order);
    return text(200, "unknown");
  }

  // Деньги уже учтены — сбой уведомлений не повод просить повтор.
  const toUser = userText(r, cb.status);
  if (toUser) await d.tg.sendMessage(r.tg_id, toUser).catch((e) => console.error("platega notify user failed", e));
  if (["DISPUTED", "CHARGEBACKED", "PARTIALLY_REFUNDED", "CONFIRMED"].includes(cb.status)) {
    const ev = cb.status === "CONFIRMED" ? null : await d.db.evidence(r.order_id).catch(() => null);
    const toAdmin = adminText(r, cb.status, ev);
    if (toAdmin && d.adminTgId) {
      await d.tg.sendMessage(d.adminTgId, toAdmin).catch((e) => console.error("platega notify admin failed", e));
    }
  }
  return text(200, "ok");
}
