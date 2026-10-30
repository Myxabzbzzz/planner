import { assert, assertEquals } from "jsr:@std/assert@1";
import type { Button, Tg } from "../_shared/telegram.ts";
import { type Callback, type CallbackResult, handleWebhook, type WebhookDb } from "./handler.ts";

const ADMIN = 1;

class FakeTg implements Tg {
  sent: Array<{ chatId: number; text: string; buttons?: Button[][] }> = [];
  async sendMessage(chatId: number, text: string, buttons?: Button[][]) {
    this.sent.push({ chatId, text, buttons });
    return { message_id: 1 };
  }
  async editMessage() {}
  async answerCallback() {}
  async deleteMessage() {}
}

class FakeDb implements WebhookDb {
  calls: Callback[] = [];
  result: CallbackResult | null | Error = null;
  async callback(c: Callback) {
    this.calls.push(c);
    if (this.result instanceof Error) throw this.result;
    return this.result;
  }
  async evidence(orderId: string) {
    return {
      order_id: orderId, transaction_id: "tx-1", plan: "year", amount_rub: 2090, created_at: "2026-10-30T10:00:00Z",
      confirmed_at: "2026-10-30T10:02:00Z", tg_id: 7, tg_username: "me", name: "Имя", registered_at: "2026-10-01T09:00:00Z",
      terms_accepted_at: "2026-10-01T09:01:00Z", terms_version: "2026-10-15", usage_since_payment: { voice: 12, text: 30 },
      last_activity_at: "2026-11-02T08:00:00Z",
    };
  }
}

const result = (r: Partial<CallbackResult>): CallbackResult => ({
  order_id: "o-1", kind: "payment", applied: false, status: "confirmed", previous: "pending", tg_id: 7, plan: "year",
  pro_until: "2027-10-30T13:00", ...r,
});

function setup() {
  const db = new FakeDb(), tg = new FakeTg();
  return { db, tg, deps: { merchantId: "m-1", secret: "s-1", db, tg, adminTgId: ADMIN } };
}

const post = (body: unknown, headers: Record<string, string> = { "X-MerchantId": "m-1", "X-Secret": "s-1" }) =>
  new Request("https://x.supabase.co/functions/v1/platega-webhook", {
    method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body),
  });

const confirmed = { id: "tx-1", amount: 2090, currency: "RUB", status: "CONFIRMED", paymentMethod: 2, payload: "o-1" };

Deno.test("platega webhook: wrong or missing secret is refused before touching the base", async () => {
  const { db, deps } = setup();
  for (const h of [{ "X-MerchantId": "m-1", "X-Secret": "nope" }, { "X-MerchantId": "other", "X-Secret": "s-1" }, {}]) {
    assertEquals((await handleWebhook(post(confirmed, h as Record<string, string>), deps)).status, 403);
  }
  assertEquals(db.calls, []);
});

Deno.test("platega webhook: a body that is not a Platega callback is a 400", async () => {
  const { db, deps } = setup();
  assertEquals((await handleWebhook(post({ id: "tx", status: "PAID" }), deps)).status, 400);
  assertEquals((await handleWebhook(post("hello"), deps)).status, 400);
  assertEquals(db.calls, []);
});

Deno.test("platega webhook: CONFIRMED turns Pro on and tells the payer once, repeats stay silent", async () => {
  const { db, tg, deps } = setup();
  db.result = result({ applied: true });
  const res = await handleWebhook(post(confirmed), deps);
  assertEquals(res.status, 200);
  assertEquals(db.calls[0], { order: "o-1", id: "tx-1", subscription: null, status: "CONFIRMED", amount: 2090, currency: "RUB", nextCharge: null });
  assertEquals(tg.sent, [{ chatId: 7, text: "⭐ Pro активен до 30.10.2027. Спасибо!", buttons: undefined }]);

  db.result = result({ applied: false, previous: "confirmed" });
  await handleWebhook(post(confirmed), deps);
  assertEquals(tg.sent.length, 1);
});

Deno.test("platega webhook: a subscription charge passes the subscription and next charge date", async () => {
  const { db, tg, deps } = setup();
  db.result = result({ applied: true, plan: "month", pro_until: "2026-12-01T12:00" });
  await handleWebhook(post({ id: "tx-7", subscriptionId: "sub-1", amount: 280, currency: "RUB", status: "CONFIRMED", paymentMethod: 6, payload: "", nextChargeAt: "2026-11-30T09:00:00Z" }), deps);
  assertEquals(db.calls[0].subscription, "sub-1");
  assertEquals(db.calls[0].nextCharge, "2026-11-30T09:00:00Z");
  assertEquals(db.calls[0].order, "");
  assert(tg.sent[0].text.includes("01.12.2026"));
});

Deno.test("platega webhook: a base failure asks Platega to retry, an unknown order does not", async () => {
  const { db, deps } = setup();
  db.result = new Error("db down");
  assertEquals((await handleWebhook(post(confirmed), deps)).status, 500);
  db.result = null;
  assertEquals((await handleWebhook(post(confirmed), deps)).status, 200);
});

Deno.test("platega webhook: a dispute brings the owner the evidence and the rule not to refund", async () => {
  const { db, tg, deps } = setup();
  db.result = result({ status: "disputed", previous: "confirmed" });
  await handleWebhook(post({ ...confirmed, status: "DISPUTED" }), deps);
  assertEquals(tg.sent.length, 1);
  const m = tg.sent[0];
  assertEquals(m.chatId, ADMIN);
  for (const s of ["DISPUTED", "tx-1", "@me", "tg id 7", "2 090 ₽", "voice 12", "text 30", "2026-10-30 10:02 UTC", "Не возвращай деньги"]) {
    assert(m.text.includes(s), s);
  }
  // тот же спор повторно — не дублируем
  db.result = result({ status: "disputed", previous: "disputed" });
  await handleWebhook(post({ ...confirmed, status: "DISPUTED" }), deps);
  assertEquals(tg.sent.length, 1);
});

Deno.test("platega webhook: chargeback and amount mismatch reach the owner, not the payer", async () => {
  const { db, tg, deps } = setup();
  db.result = result({ status: "chargebacked", previous: "confirmed" });
  await handleWebhook(post({ ...confirmed, status: "CHARGEBACKED" }), deps);
  db.result = result({ status: "mismatch", previous: "pending" });
  await handleWebhook(post({ ...confirmed, amount: 1 }), deps);
  assertEquals(tg.sent.map((m) => m.chatId), [ADMIN, ADMIN]);
  assert(tg.sent[0].text.includes("Pro за него снят"));
  assert(tg.sent[1].text.includes("не совпали"));
});

Deno.test("platega webhook: subscription statuses tell the payer what happened with the autopay", async () => {
  const { db, tg, deps } = setup();
  const sub = (status: string, r: Partial<CallbackResult>) => {
    db.result = result({ kind: "subscription", plan: "month", ...r });
    return handleWebhook(post({ id: "sub-1", amount: 280, currency: "RUB", status, payload: "" }), deps);
  };
  await sub("SUBSCRIPTION_ACTIVATED", { status: "active", previous: "pending" });
  await sub("SUBSCRIPTION_PAST_DUE", { status: "past_due", previous: "active" });
  await sub("SUBSCRIPTION_CANCELLED", { status: "cancelled", previous: "past_due", pro_until: "2026-11-29T12:00" });
  await sub("SUBSCRIPTION_CANCELLED", { status: "cancelled", previous: "cancelled" });
  await sub("SUBSCRIPTION_FAILED", { status: "failed", previous: "pending" });
  assertEquals(tg.sent.map((m) => m.chatId), [7, 7, 7]);
  assert(tg.sent[0].text.includes("Не получилось списать"));
  assert(tg.sent[1].text.includes("Автопродление Pro отключено") && tg.sent[1].text.includes("29.11.2026"));
  assert(tg.sent[2].text.includes("не подключился"));
  assertEquals(db.calls[0].subscription, null);
  assertEquals(db.calls[0].id, "sub-1");
});

Deno.test("platega webhook: a failed Telegram message does not make Platega resend the payment", async () => {
  const { db, tg, deps } = setup();
  tg.sendMessage = () => Promise.reject(new Error("bot blocked"));
  db.result = result({ applied: true });
  assertEquals((await handleWebhook(post(confirmed), deps)).status, 200);
});
