import { assert, assertEquals } from "jsr:@std/assert@1";
import { handleUpdate, RetryLater, TERMS_VERSION } from "./handlers.ts";
import type { Db, NewInbox, Queue, Subscription, User } from "./db.ts";
import type { Invoice, Payments } from "../_shared/telegram.ts";
import type { Button, Tg } from "../_shared/telegram.ts";
import type { Platega } from "../_shared/platega.ts";
import { FakeMenuDb } from "./testing.ts";

const ADMIN = 100;
const INBOX_ID = "11111111-1111-1111-1111-111111111111";
let nextUpdate = 1;

class FakeDb implements Db {
  users: User[] = [];
  invites = new Set<string>();
  inviteIds = new Set<number>();
  inbox: NewInbox[] = [];
  online = true;
  rates: Record<string, number> | null = { USD: 1, UZS: 11818, GBP: 0.74 };
  reviews: Array<[string, string, number, string]> = [];
  seenUpdates = new Set<number>();
  touched: Array<[number, string | null, string]> = [];
  retried: string[] = [];
  cancelled: string[] = [];
  replies: Array<[string, number]> = [];
  failCreateInbox = false;
  queueData: Queue = { waiting: 0, needs_review: 0, failed: 0, oldest: null };
  async findUser(tgId: number) { return this.users.find((u) => u.tg_id === tgId) ?? null; }
  /** Старые тесты проверяют то, что после соглашения; шаг соглашения — в своих тестах (newcomersAccept = false). */
  newcomersAccept = true;
  accepted: Array<[string, string]> = [];
  async acceptTerms(userId: string, version: string) {
    const u = this.users.find((x) => x.id === userId)!;
    if (u.terms_accepted_at) return false;
    u.terms_accepted_at = "2026-10-15T10:00:00Z";
    this.accepted.push([userId, version]);
    return true;
  }
  async createUser(u: Omit<User, "id" | "onboarded_at" | "base_currency">) {
    const user: User = { ...u, id: `u${this.users.length + 1}`, onboarded_at: null, base_currency: null,
      terms_accepted_at: this.newcomersAccept ? "2026-10-01T00:00:00Z" : null };
    this.users.push(user);
    return user;
  }
  async recordUpdate(id: number | undefined) {
    if (id === undefined) return true;
    if (this.seenUpdates.has(id)) return false;
    this.seenUpdates.add(id);
    return true;
  }
  async touchUser(tgId: number, username: string | null, name: string) {
    this.touched.push([tgId, username, name]);
    const u = this.users.find((x) => x.tg_id === tgId);
    if (u) u.tg_username = username;
  }
  async claimInvite(tgId: number, username: string | null) {
    if (this.inviteIds.delete(tgId)) return true;
    return username !== null && this.invites.delete(username);
  }
  async invite(username: string | null, tgId?: number) {
    if (tgId !== undefined) this.inviteIds.add(tgId);
    if (username) this.invites.add(username);
    if (tgId !== undefined) for (const u of this.users) if (u.tg_id === tgId) u.is_allowed = true;
  }
  async revoke(username: string | null, tgId?: number) {
    let n = 0;
    if (username && this.invites.delete(username)) n++;
    if (tgId !== undefined && this.inviteIds.delete(tgId)) n++;
    for (const u of this.users) {
      if (u.is_admin) continue;
      if ((username && u.tg_username === username) || u.tg_id === tgId) {
        u.is_allowed = false;
        n++;
      }
    }
    return n;
  }
  async setInboxReply(id: string, messageId: number) { this.replies.push([id, messageId]); }
  async retryInbox(_u: string, id: string) { this.retried.push(id); return id === INBOX_ID; }
  async cancelInbox(_u: string, id: string) { this.cancelled.push(id); return id === INBOX_ID; }
  async queue() { return this.queueData; }
  payments: Array<[string, string, string, number, string | null, boolean]> = [];
  paidCharges = new Set<string>();
  sub: Subscription = { status: "free", pro_until: null, ai_left: 2, ai_per_day: 3 };
  async applyPayment(userId: string, chargeId: string, plan: string, stars: number, until: string | null, recurring: boolean) {
    this.payments.push([userId, chargeId, plan, stars, until, recurring]);
    if (this.paidCharges.has(chargeId)) return false;
    this.paidCharges.add(chargeId);
    this.sub = { status: plan === "lifetime" ? "lifetime" : "pro", pro_until: plan === "lifetime" ? null : "2026-11-07T10:00", ai_left: null, ai_per_day: 3 };
    return true;
  }
  regular: { id: string; created: boolean; title: string; amount: number; base_currency: string } | null =
    { id: "tx1", created: true, title: "Яндекс Плюс", amount: 299, base_currency: "RUB" };
  async recordRegular() {
    const r = this.regular;
    if (r) this.regular = { ...r, created: false };
    return r;
  }
  orders: Array<{ userId: string; plan: string; amount: number; kind: string; plategaId?: string }> = [];
  async createPlategaOrder(userId: string, plan: string, amount: number, kind: "payment" | "subscription") {
    this.orders.push({ userId, plan, amount, kind });
    return `o${this.orders.length}`;
  }
  async attachPlategaOrder(orderId: string, plategaId: string) {
    this.orders[Number(orderId.slice(1)) - 1].plategaId = plategaId;
  }
  activeSub: string | null = null;
  cancelledSubs: string[] = [];
  async activePlategaSubscription() { return this.activeSub; }
  async markPlategaCancelled(id: string) {
    this.cancelledSubs.push(id);
    this.activeSub = null;
    this.sub = { ...this.sub, autorenew: false };
  }
  failSubscription = false;
  async subscription() {
    if (this.failSubscription) throw new Error("db is down");
    return this.sub;
  }
  async onboard(userId: string, currency: string) {
    const u = this.users.find((x) => x.id === userId)!;
    u.base_currency = currency;
    u.onboarded_at = "2026-10-01T00:00:00Z";
  }
  async knownCurrency(code: string) { return this.rates ? code in this.rates : true; }
  async workerOnline() { return this.online; }
  limited = new Set<string>();
  rateCalls: string[] = [];
  async rateLimit(_userId: string, action: string) { this.rateCalls.push(action); return !this.limited.has(action); }
  async createInbox(row: NewInbox) {
    if (this.failCreateInbox) throw new Error("db is down");
    this.inbox.push(row);
    return INBOX_ID;
  }
  async deleteRecords(_u: string, _i: string) { return 2; }
  restored: string[] = [];
  async restoreRecords(_u: string, i: string) { this.restored.push(i); return 2; }
  async resolveTime() { return true; }
  async resolveReview(u: string, i: string, idx: number, kind: string) {
    this.reviews.push([u, i, idx, kind]);
    return true;
  }
}

class FakeTg implements Tg {
  sent: Array<{ chatId: number; text: string; buttons?: Button[][] }> = [];
  edited: Array<{ chatId: number; messageId: number; text: string; buttons?: Button[][] }> = [];
  answered: string[] = [];
  async sendMessage(chatId: number, text: string, buttons?: Button[][]) {
    this.sent.push({ chatId, text, buttons });
    return { message_id: 500 + this.sent.length };
  }
  async editMessage(chatId: number, messageId: number, text: string, buttons?: Button[][]) {
    this.edited.push({ chatId, messageId, text, buttons });
  }
  answerTexts: Array<string | undefined> = [];
  async answerCallback(id: string, text?: string) {
    this.answered.push(id);
    this.answerTexts.push(text);
  }
  deleted: Array<[number, number]> = [];
  async deleteMessage(chatId: number, messageId: number) { this.deleted.push([chatId, messageId]); }
}

function setup() {
  const db = new FakeDb();
  const tg = new FakeTg();
  return { db, tg, deps: { db, tg, adminTgId: ADMIN, menu: new FakeMenuDb(), supabaseUrl: "https://x.supabase.co" } };
}

const msg = (fromId: number, extra: Record<string, unknown>, username = "friend") => ({
  update_id: nextUpdate++,
  message: { chat: { id: fromId, type: "private" }, from: { id: fromId, username, first_name: "Имя" }, ...extra },
});

const cb = (data: string, fromId = ADMIN, messageId = 9) => ({
  update_id: nextUpdate++,
  callback_query: { id: `cb${nextUpdate}`, data, from: { id: fromId, first_name: "Имя" }, message: { chat: { id: fromId }, message_id: messageId } },
});

function onboarded(db: FakeDb, tgId = ADMIN) {
  db.users.push({
    id: "u-on", tg_id: tgId, tg_username: "me", is_allowed: true, is_admin: tgId === ADMIN,
    onboarded_at: "2026-10-01T00:00:00Z", base_currency: "UZS", terms_accepted_at: "2026-10-01T00:00:00Z",
  });
}

Deno.test("stranger without invite is refused and not stored", async () => {
  const { db, tg, deps } = setup();
  await handleUpdate(msg(7, { text: "/start" }), deps);
  assertEquals(db.users.length, 0);
  assert(tg.sent[0].text.includes("Доступ по приглашению"));
});

Deno.test("admin /start creates admin and asks currency", async () => {
  const { db, tg, deps } = setup();
  await handleUpdate(msg(ADMIN, { text: "/start" }, "Owner"), deps);
  assertEquals(db.users[0].is_admin, true);
  assertEquals(db.users[0].tg_username, "owner");
  assert(tg.sent[0].text.includes("базовую валюту"));
  assertEquals(tg.sent[0].buttons![0][0].callback_data, "cur:UZS");
});

Deno.test("invited user is created on /start", async () => {
  const { db, deps } = setup();
  db.invites.add("friend");
  await handleUpdate(msg(7, { text: "/start" }), deps);
  assertEquals(db.users.length, 1);
  assertEquals(db.users[0].is_admin, false);
});

const TRIAL: Subscription = { status: "trial", pro_until: "2026-10-08T10:00", ai_left: null, ai_per_day: 3 };

Deno.test("currency button onboards and edits message", async () => {
  const { db, tg, deps } = setup();
  db.sub = TRIAL;
  await handleUpdate(msg(ADMIN, { text: "/start" }), deps);
  await handleUpdate(cb("cur:UZS", ADMIN, 501), deps);
  assertEquals(db.users[0].base_currency, "UZS");
  assert(tg.edited[0].text.includes("UZS"));
  assert(tg.edited[0].text.includes("7 дней Pro"));
  assertEquals(tg.answered.length, 1);
});

Deno.test("returning user without a trial gets no trial note on currency button", async () => {
  const { db, tg, deps } = setup();
  await handleUpdate(msg(ADMIN, { text: "/start" }), deps);
  await handleUpdate(cb("cur:UZS", ADMIN, 501), deps);
  assert(tg.edited[0].text.includes("UZS"));
  assert(!tg.edited[0].text.includes("7 дней Pro"));
});

Deno.test("typed currency shows the trial note only to a trial user", async () => {
  for (const [sub, note] of [[TRIAL, true], [undefined, false]] as const) {
    const { db, tg, deps } = setup();
    if (sub) db.sub = sub;
    await handleUpdate(msg(ADMIN, { text: "/start" }), deps);
    await handleUpdate(msg(ADMIN, { text: "gbp" }), deps);
    const done = tg.sent.at(-1)!.text;
    assert(done.includes("Базовая валюта — GBP"));
    assertEquals(done.includes("7 дней Pro"), note);
  }
});

Deno.test("subscription failure just omits the trial note", async () => {
  const { db, tg, deps } = setup();
  db.sub = TRIAL;
  db.failSubscription = true;
  await handleUpdate(msg(ADMIN, { text: "/start" }), deps);
  await handleUpdate(msg(ADMIN, { text: "UZS" }), deps);
  assertEquals(db.users[0].base_currency, "UZS");
  const done = tg.sent.find((m) => m.text.includes("Базовая валюта — UZS"))!;
  assert(!done.text.includes("7 дней Pro"));
});

Deno.test("typed currency code onboards", async () => {
  const { db, deps } = setup();
  await handleUpdate(msg(ADMIN, { text: "/start" }), deps);
  await handleUpdate(msg(ADMIN, { text: " gbp " }), deps);
  assertEquals(db.users[0].base_currency, "GBP");
});

Deno.test("unknown currency code is rejected", async () => {
  const { db, tg, deps } = setup();
  await handleUpdate(msg(ADMIN, { text: "/start" }), deps);
  await handleUpdate(msg(ADMIN, { text: "XYZ" }), deps);
  assertEquals(db.users[0].base_currency, null);
  assert(tg.sent.at(-1)!.text.includes("Не знаю валюту XYZ"));
});

Deno.test("text before onboarding asks for currency, no inbox", async () => {
  const { db, tg, deps } = setup();
  await handleUpdate(msg(ADMIN, { text: "/start" }), deps);
  await handleUpdate(msg(ADMIN, { text: "кофе 40 000" }), deps);
  assertEquals(db.inbox.length, 0);
  assert(tg.sent.at(-1)!.text.includes("базовую валюту"));
});

Deno.test("text goes to inbox with ack ids when worker online", async () => {
  const { db, tg, deps } = setup();
  onboarded(db);
  await handleUpdate(msg(ADMIN, { text: "кофе 40 000" }), deps);
  assertEquals(tg.sent[0].text, "⏳ Разбираю…");
  assertEquals(db.inbox[0], { user_id: "u-on", source: "text", text: "кофе 40 000", reply_chat_id: ADMIN });
  assertEquals(db.replies, [[INBOX_ID, 501]]);
});

Deno.test("voice is queued with offline notice when worker is down", async () => {
  const { db, tg, deps } = setup();
  onboarded(db);
  db.online = false;
  await handleUpdate(msg(ADMIN, { voice: { file_id: "F1", duration: 3 } }), deps);
  assert(tg.sent[0].text.includes("когда ИИ проснётся"));
  assert(!tg.sent[0].text.includes("В очереди"));
  assertEquals(db.inbox[0].source, "voice");
  assertEquals(db.inbox[0].audio_ref, "F1");
});

Deno.test("/allow is admin-only", async () => {
  const { db, tg, deps } = setup();
  onboarded(db, 7);
  await handleUpdate(msg(7, { text: "/allow @pal" }), deps);
  assertEquals(db.invites.size, 0);
  assert(tg.sent[0].text.includes("только для владельца"));
});

Deno.test("admin /allow and /deny manage invites", async () => {
  const { db, deps } = setup();
  onboarded(db);
  await handleUpdate(msg(ADMIN, { text: "/allow @Pal" }), deps);
  assert(db.invites.has("pal"));
  await handleUpdate(msg(ADMIN, { text: "/deny pal" }), deps);
  assert(!db.invites.has("pal"));
});

Deno.test("review callback resolves review", async () => {
  const { db, tg, deps } = setup();
  onboarded(db);
  await handleUpdate(cb(`rv:${INBOX_ID}:0:expense`), deps);
  assertEquals(db.reviews, [["u-on", INBOX_ID, 0, "expense"]]);
  assert(tg.edited[0].text.includes("Расход"));
});

Deno.test("review callback rejects unknown kind", async () => {
  const { db, deps } = setup();
  onboarded(db);
  await handleUpdate(cb(`rv:${INBOX_ID}:0:hack`), deps);
  assertEquals(db.reviews.length, 0);
});

Deno.test("review callback rejects prototype keys as kind", async () => {
  const { db, deps } = setup();
  onboarded(db);
  await handleUpdate(cb(`rv:${INBOX_ID}:0:toString`), deps);
  assertEquals(db.reviews.length, 0);
});

Deno.test("review ack has no hourglass", async () => {
  const { db, tg, deps } = setup();
  onboarded(db);
  await handleUpdate(cb(`rv:${INBOX_ID}:0:expense`), deps);
  assert(!tg.edited[0].text.includes("⏳"));
});

Deno.test("open access: stranger gets in and is asked for currency", async () => {
  const { db, tg, deps } = setup();
  await handleUpdate(msg(7, { text: "/start" }, "stranger"), { ...deps, openAccess: true });
  assertEquals(db.users.length, 1);
  assertEquals(db.users[0].is_allowed, true);
  assertEquals(db.users[0].is_admin, false);
  assert(tg.sent[0].text.includes("базовую валюту"));
});

Deno.test("open access: a denied user stays denied", async () => {
  const { db, tg, deps } = setup();
  db.users.push({
    id: "u-x", tg_id: 7, tg_username: "stranger", is_allowed: false, is_admin: false,
    onboarded_at: "2026-10-01T00:00:00Z", base_currency: "UZS",
  });
  await handleUpdate(msg(7, { text: "кофе 40 000" }, "stranger"), { ...deps, openAccess: true });
  assert(tg.sent[0].text.includes("Доступ по приглашению"));
  assertEquals(db.inbox.length, 0);
});

Deno.test("#13 a repeated update_id is ignored: no double ack, no double inbox row", async () => {
  const { db, tg, deps } = setup();
  onboarded(db);
  const u = msg(ADMIN, { text: "кофе 40 000" });
  await handleUpdate(u, deps);
  await handleUpdate(u, deps);
  assertEquals(db.inbox.length, 1);
  assertEquals(tg.sent.length, 1);
});

Deno.test("#12 a failing insert tells the user instead of leaving an eternal hourglass", async () => {
  const { db, tg, deps } = setup();
  onboarded(db);
  db.failCreateInbox = true;
  await handleUpdate(msg(ADMIN, { text: "кофе 40 000" }), deps);
  assertEquals(db.inbox.length, 0);
  assertEquals(tg.sent.length, 1);
  assert(tg.sent[0].text.includes("Не смог принять запись"));
  assert(!tg.sent[0].text.includes("⏳ Разбираю"));
});

Deno.test("#12 ack carries a cancel button and is linked to the row after the insert", async () => {
  const { db, tg, deps } = setup();
  onboarded(db);
  await handleUpdate(msg(ADMIN, { text: "кофе" }), deps);
  assertEquals(tg.sent[0].buttons, [[{ text: "🚫 Отменить", callback_data: `cxl:${INBOX_ID}` }]]);
  assertEquals(db.replies, [[INBOX_ID, 501]]);
});

Deno.test("#5 resolving a review promises to write, not that it is written", async () => {
  const { db, tg, deps } = setup();
  onboarded(db);
  await handleUpdate(cb(`rv:${INBOX_ID}:0:event`), deps);
  assertEquals(tg.edited[0].text, "Принял: 📅 Встреча — записываю…");
  db.online = false;
  await handleUpdate(cb(`rt:${INBOX_ID}:0:1500`), deps);
  assertEquals(tg.edited[1].text, "Принял: 📅 15:00 — запишу, когда ИИ проснётся.");
});

Deno.test("#5 skipping stays a plain skip", async () => {
  const { db, tg, deps } = setup();
  onboarded(db);
  await handleUpdate(cb(`rv:${INBOX_ID}:0:drop`), deps);
  assertEquals(tg.edited[0].text, "🗑 Пропущено.");
});

Deno.test("#11 retry button puts the row back in the queue", async () => {
  const { db, tg, deps } = setup();
  onboarded(db);
  await handleUpdate(cb(`rtx:${INBOX_ID}`), deps);
  assertEquals(db.retried, [INBOX_ID]);
  assert(tg.edited[0].text.includes("Пробую разобрать снова"));
});

Deno.test("#11 retry of an already-queued row says so instead of lying", async () => {
  const { db, tg, deps } = setup();
  onboarded(db);
  await handleUpdate(cb("rtx:22222222-2222-2222-2222-222222222222"), deps);
  assertEquals(tg.edited.length, 0);
});

Deno.test("#10 cancel removes the record", async () => {
  const { db, tg, deps } = setup();
  onboarded(db);
  await handleUpdate(cb(`cxl:${INBOX_ID}`), deps);
  assertEquals(db.cancelled, [INBOX_ID]);
  assert(tg.edited[0].text.includes("убрана"));
});

Deno.test("#38 a malformed id in a callback answers instead of throwing", async () => {
  const { db, tg, deps } = setup();
  onboarded(db);
  for (const data of ["del:abc", "rtx:abc", "cxl:abc", "rv:abc:0:expense", "rt:abc:0:1500"]) {
    await handleUpdate(cb(data), deps);
  }
  assertEquals(tg.edited.length, 0);
  assertEquals(tg.answered.length, 5);
  assertEquals(db.reviews.length, 0);
});

Deno.test("#7 username is refreshed on every update, so /deny by the fresh nick works", async () => {
  const { db, deps } = setup();
  db.users.push({
    id: "u-f", tg_id: 7, tg_username: "old_nick", is_allowed: true, is_admin: false,
    onboarded_at: "2026-10-01T00:00:00Z", base_currency: "UZS",
  });
  onboarded(db);
  await handleUpdate(msg(7, { text: "привет" }, "new_nick"), deps);
  assertEquals(db.users[0].tg_username, "new_nick");
  await handleUpdate(msg(ADMIN, { text: "/deny @new_nick" }), deps);
  assertEquals(db.users[0].is_allowed, false);
});

Deno.test("#7 invite is consumed on first login, a recycled nick gets nothing", async () => {
  const { db, deps } = setup();
  db.invites.add("pal");
  await handleUpdate(msg(7, { text: "/start" }, "pal"), deps);
  assertEquals(db.users.length, 1);
  await handleUpdate(msg(8, { text: "/start" }, "pal"), deps);
  assertEquals(db.users.length, 1);
});

Deno.test("#7 admin can allow by numeric telegram id", async () => {
  const { db, tg, deps } = setup();
  onboarded(db);
  await handleUpdate(msg(ADMIN, { text: "/allow 123456789" }), deps);
  assert(db.inviteIds.has(123456789));
  assert(tg.sent[0].text.includes("id 123456789"));
});

Deno.test("#7 /deny of someone who never had access says so", async () => {
  const { tg, deps, db } = setup();
  onboarded(db);
  await handleUpdate(msg(ADMIN, { text: "/deny @nobody" }), deps);
  assert(tg.sent[0].text.includes("и так без доступа"));
});

Deno.test("#26 a stranger can ask for access and the owner gets a button", async () => {
  const { db, tg, deps } = setup();
  await handleUpdate(msg(7, { text: "/start" }, "stranger"), deps);
  assertEquals(tg.sent[0].buttons, [[{ text: "✋ Запросить доступ", callback_data: "ask" }]]);
  await handleUpdate(cb("ask", 7), deps);
  const toOwner = tg.sent.find((m) => m.chatId === ADMIN)!;
  assert(toOwner.text.includes("Просит доступ"));
  assertEquals(toOwner.buttons, [[{ text: "✅ Разрешить", callback_data: "inv:7" }]]);
  assertEquals(db.users.length, 0);
});

Deno.test("#26 the owner's allow button invites by id and tells the person", async () => {
  const { db, tg, deps } = setup();
  onboarded(db);
  await handleUpdate(cb("inv:7"), deps);
  assert(db.inviteIds.has(7));
  assert(tg.edited[0].text.includes("Доступ открыт"));
  assert(tg.sent.some((m) => m.chatId === 7 && m.text.includes("Доступ открыт")));
  await handleUpdate(msg(7, { text: "/start" }, "stranger"), deps);
  assertEquals(db.users.length, 2);
});

Deno.test("#26 only the owner can press the allow button", async () => {
  const { db, tg, deps } = setup();
  onboarded(db, 7);
  await handleUpdate(cb("inv:555555", 7), deps);
  assertEquals(db.inviteIds.size, 0);
  assertEquals(tg.edited.length, 0);
});

// #10: очередь перестала быть невидимой
Deno.test("#10 an offline ack says how much is already queued", async () => {
  const { db, tg, deps } = setup();
  onboarded(db);
  db.online = false;
  db.queueData = { waiting: 12, needs_review: 0, failed: 0, oldest: "2026-10-01T00:00:00Z" };
  await handleUpdate(msg(ADMIN, { text: "кофе" }), deps);
  assert(tg.sent[0].text.includes("В очереди уже 12"));
});

Deno.test("массовое удаление из чата можно отменить", async () => {
  const { db, tg, deps } = setup();
  onboarded(db);
  const inbox = "11111111-2222-3333-4444-555555555555";

  await handleUpdate(cb(`del:${inbox}`), deps);
  const removed = tg.edited.at(-1)!;
  assert(removed.text.includes("Удалено записей: 2"), removed.text);
  assertEquals(removed.buttons?.[0]?.[0]?.callback_data, `undel:${inbox}`);

  await handleUpdate(cb(`undel:${inbox}`), deps);
  assertEquals(db.restored, [inbox]);
  assert(tg.edited.at(-1)!.text.includes("Вернул записей: 2"));
});

Deno.test("отмена удаления не падает на мусорном id", async () => {
  const { db, tg, deps } = setup();
  onboarded(db);
  await handleUpdate(cb("undel:не-uuid"), deps);
  assertEquals(db.restored, []);
  assert(tg.answered.length > 0);
});


Deno.test("chat messages are rate limited per user — flood does not reach the queue", async () => {
  const { db, tg, deps } = setup();
  onboarded(db);
  db.limited.add("inbox");
  await handleUpdate(msg(ADMIN, { text: "кофе 40 000" }), deps);
  assertEquals(db.inbox.length, 0);
  assert(tg.sent.at(-1)!.text.includes("Слишком много"));
});

Deno.test("voice uses its own limit", async () => {
  const { db, deps } = setup();
  onboarded(db);
  await handleUpdate(msg(ADMIN, { voice: { file_id: "F1", duration: 3 } }), deps);
  assertEquals(db.rateCalls, ["audio"]);
});

Deno.test("too long voice is refused before it reaches the laptop", async () => {
  const { db, tg, deps } = setup();
  onboarded(db);
  await handleUpdate(msg(ADMIN, { voice: { file_id: "F1", duration: 301 } }), deps);
  assertEquals(db.inbox.length, 0);
  assert(tg.sent.at(-1)!.text.includes("5 минут"));
});

Deno.test("/privacy answers even before onboarding and links the full page", async () => {
  const { db, tg, deps } = setup();
  await handleUpdate(msg(ADMIN, { text: "/start" }), deps);
  await handleUpdate(msg(ADMIN, { text: "/privacy" }), { ...deps, miniappUrl: "https://app.example/" });
  const t = tg.sent.at(-1)!.text;
  assert(t.includes("Конфиденциальность"));
  assert(t.includes("https://app.example/privacy.html"));
  assert(t.includes("хэш Telegram id"));
  assertEquals(db.inbox.length, 0);
});

Deno.test("first greeting mentions /privacy and /terms", async () => {
  const { tg, deps } = setup();
  await handleUpdate(msg(ADMIN, { text: "/start" }), deps);
  assert(tg.sent.at(-1)!.text.includes("/privacy"));
  assert(tg.sent.at(-1)!.text.includes("/terms"));
});

Deno.test("/support and /paysupport answer anyone, even without access", async () => {
  const { db, tg, deps } = setup();
  for (const cmd of ["/support", "/paysupport"]) {
    await handleUpdate(msg(999, { text: cmd }), deps);
    const m = tg.sent.at(-1)!;
    assert(m.text.includes("@rw8js7"));
    assertEquals(m.buttons, [[{ text: "💬 Написать в поддержку", url: "https://t.me/rw8js7" }]]);
  }
  assertEquals(db.users.length, 0);
});

Deno.test("/terms links the agreement, prices and privacy even before onboarding", async () => {
  const { db, tg, deps } = setup();
  await handleUpdate(msg(ADMIN, { text: "/terms" }), { ...deps, miniappUrl: "https://app.example/" });
  const t = tg.sent.at(-1)!.text;
  for (const page of ["terms.html", "pricing.html", "privacy.html"]) assert(t.includes(`https://app.example/${page}`));
  assertEquals(db.inbox.length, 0);
});


class FakePay implements Payments {
  invoices: Invoice[] = [];
  prechecks: Array<[string, boolean, string | undefined]> = [];
  async createInvoiceLink(inv: Invoice) { this.invoices.push(inv); return `https://t.me/$inv${this.invoices.length}`; }
  async answerPreCheckoutQuery(id: string, ok: boolean, error?: string) { this.prechecks.push([id, ok, error]); }
}

function paySetup() {
  const s = setup();
  const pay = new FakePay();
  return { ...s, pay, deps: { ...s.deps, pay } };
}

Deno.test("/pro shows the status and three plans as Stars invoice links", async () => {
  const { db, tg, pay, deps } = paySetup();
  onboarded(db);
  await handleUpdate(msg(ADMIN, { text: "/pro" }), deps);
  const m = tg.sent.at(-1)!;
  assert(m.text.includes("Free") && m.text.includes("2 из 3"));
  assertEquals(pay.invoices.map((i) => i.payload), ["pro:month", "pro:year", "pro:lifetime"]);
  assertEquals(pay.invoices[0].subscriptionPeriod, 2592000);
  assertEquals(pay.invoices[1].subscriptionPeriod, undefined);
  assertEquals(m.buttons!.flat().map((b) => b.url), ["https://t.me/$inv1", "https://t.me/$inv2", "https://t.me/$inv3"]);
});

Deno.test("/pro links the agreement before payment", async () => {
  const { db, tg, deps } = paySetup();
  onboarded(db);
  await handleUpdate(msg(ADMIN, { text: "/pro" }), { ...deps, miniappUrl: "https://app.example/" });
  assert(tg.sent.at(-1)!.text.includes("https://app.example/terms.html"));
});

Deno.test("the «⭐ Pro» button under the limit message opens the same plans", async () => {
  const { db, tg, pay, deps } = paySetup();
  onboarded(db);
  await handleUpdate(cb("pro"), deps);
  assertEquals(pay.invoices.length, 3);
  assert(tg.sent.at(-1)!.text.includes("Pro"));
});

Deno.test("pre-checkout: our plan from a known user is approved, anything else is declined", async () => {
  const { db, pay, deps } = paySetup();
  onboarded(db);
  await handleUpdate({ update_id: nextUpdate++, pre_checkout_query: { id: "q1", from: { id: ADMIN }, currency: "XTR", total_amount: 150, invoice_payload: "pro:month" } }, deps);
  await handleUpdate({ update_id: nextUpdate++, pre_checkout_query: { id: "q2", from: { id: ADMIN }, currency: "XTR", total_amount: 150, invoice_payload: "pro:forever" } }, deps);
  await handleUpdate({ update_id: nextUpdate++, pre_checkout_query: { id: "q3", from: { id: 4242 }, currency: "XTR", total_amount: 150, invoice_payload: "pro:month" } }, deps);
  assertEquals(pay.prechecks.map(([id, ok]) => [id, ok]), [["q1", true], ["q2", false], ["q3", false]]);
});

Deno.test("Founder: /pro shows the seats left, hides the plan when sold out and declines a stale link", async () => {
  const { db, tg, pay, deps } = paySetup();
  onboarded(db);
  db.sub = { ...db.sub, founder_sold: 97 };
  await handleUpdate(msg(ADMIN, { text: "/pro" }), deps);
  const labels = tg.sent.at(-1)!.buttons!.flat().map((b) => b.text);
  assert(labels[1].includes("4 месяца в подарок"));
  assert(labels[0].includes("280 ₽ · 150 ⭐"));
  assert(labels[1].includes("2 090 ₽ · 1100 ⭐"));
  assert(labels[2].includes("осталось 3 из 100 мест"));

  db.sub = { ...db.sub, founder_sold: 100 };
  pay.invoices = [];
  await handleUpdate(msg(ADMIN, { text: "/pro" }), deps);
  assertEquals(pay.invoices.map((i) => i.payload), ["pro:month", "pro:year"]);
  await handleUpdate({ update_id: nextUpdate++, pre_checkout_query: { id: "q9", from: { id: ADMIN }, currency: "XTR", total_amount: 2200, invoice_payload: "pro:lifetime" } }, deps);
  assertEquals(pay.prechecks.at(-1)!.slice(0, 2), ["q9", false]);
  assert(pay.prechecks.at(-1)![2]!.includes("Founder"));
});

Deno.test("successful payment turns Pro on once, even if Telegram repeats it", async () => {
  const { db, tg, deps } = paySetup();
  onboarded(db);
  const paid = (charge: string) => msg(ADMIN, { successful_payment: {
    currency: "XTR", total_amount: 150, invoice_payload: "pro:month", telegram_payment_charge_id: charge,
    subscription_expiration_date: 1791108000, is_recurring: true, is_first_recurring: true,
  } });
  await handleUpdate(paid("ch-1"), deps);
  await handleUpdate(paid("ch-1"), deps);
  assertEquals(db.payments[0], ["u-on", "ch-1", "month", 150, new Date(1791108000 * 1000).toISOString(), true]);
  assertEquals(db.inbox.length, 0);
  assertEquals(tg.sent.filter((m) => m.text.includes("Pro активен")).length, 1);
});

Deno.test("оплата не теряется, если база упала при зачислении: просим Telegram повторить тот же апдейт", async () => {
  const { db, tg, deps } = paySetup();
  onboarded(db);
  const update = msg(ADMIN, { successful_payment: {
    currency: "XTR", total_amount: 1200, invoice_payload: "pro:year", telegram_payment_charge_id: "ch-down",
  } });
  const apply = db.applyPayment.bind(db);
  db.applyPayment = () => Promise.reject(new Error("db down"));
  let err: unknown;
  await handleUpdate(update, deps).catch((e) => (err = e));
  assert(err instanceof RetryLater, "сбой зачисления должен вернуть Telegram ошибку, а не 200");

  db.applyPayment = apply;
  await handleUpdate(update, deps); // Telegram прислал тот же update_id ещё раз
  assertEquals(db.paidCharges.has("ch-down"), true);
  assertEquals(tg.sent.filter((m) => m.text.includes("Pro активен")).length, 1);

  await handleUpdate(update, deps); // и ещё раз — второй раз не зачисляем и не пишем
  assertEquals(tg.sent.filter((m) => m.text.includes("Pro активен")).length, 1);
});

Deno.test("«Записать трату» под напоминанием записывает один раз и правит сообщение", async () => {
  const { db, tg, deps } = setup();
  onboarded(db);
  const id = "11111111-2222-3333-4444-555555555555";
  await handleUpdate(cb(`rp:${id}`), deps);
  assertEquals(tg.edited.at(-1)!.text, "💸 Записал: Яндекс Плюс — 299 ₽");
  await handleUpdate(cb(`rp:${id}`), deps);
  assertEquals(tg.answerTexts.at(-1), "Уже записано");
  db.regular = null;
  await handleUpdate(cb(`rp:${id}`), deps);
  assertEquals(tg.answerTexts.at(-1), "Этот платёж больше не отслеживается");
});

Deno.test("фото чека в Pro уходит в очередь с подписью, на Free — предложение Pro", async () => {
  const { db, tg, deps } = setup();
  onboarded(db);
  db.sub = { status: "pro", pro_until: "2026-11-01T00:00", ai_left: null, ai_per_day: 3 };
  await handleUpdate(msg(ADMIN, { photo: [{ file_id: "small" }, { file_id: "BIG" }], caption: "обед с командой" }), deps);
  assertEquals(db.inbox.at(-1), { user_id: db.users[0].id, source: "photo", image_ref: "BIG", text: "обед с командой", reply_chat_id: ADMIN });

  await handleUpdate(msg(ADMIN, { document: { file_id: "DOC", mime_type: "image/jpeg" } }), deps);
  assertEquals(db.inbox.at(-1)!.image_ref, "DOC");

  db.sub = { status: "free", pro_until: null, ai_left: 3, ai_per_day: 3 };
  const before = db.inbox.length;
  await handleUpdate(msg(ADMIN, { photo: [{ file_id: "X" }] }), deps);
  assertEquals(db.inbox.length, before);
  assert(tg.sent.at(-1)!.text.includes("функция Pro"));
  assertEquals(tg.sent.at(-1)!.buttons, [[{ text: "⭐ Pro", callback_data: "pro" }]]);
});

Deno.test("новичок после /start сначала принимает соглашение, потом выбирает валюту", async () => {
  const { db, tg, deps } = setup();
  db.newcomersAccept = false;
  const d = { ...deps, miniappUrl: "https://app.example/" };
  await handleUpdate(msg(ADMIN, { text: "/start" }), d);
  const prompt = tg.sent.at(-1)!;
  assert(prompt.text.includes("пользовательское соглашение"));
  assertEquals(prompt.buttons!.flat().map((b) => b.url ?? b.callback_data),
    ["https://app.example/terms.html", "https://app.example/privacy.html", "terms"]);

  // пока не принял — ни валюты, ни записей; /terms и /privacy читать можно
  await handleUpdate(msg(ADMIN, { text: "кофе 100" }), d);
  assertEquals(db.inbox.length, 0);
  assert(tg.sent.at(-1)!.text.includes("Принимаю"));
  await handleUpdate(msg(ADMIN, { text: "/terms" }), d);
  assert(tg.sent.at(-1)!.text.includes("terms.html"));

  await handleUpdate(cb("terms"), d);
  assertEquals(db.accepted, [[db.users[0].id, TERMS_VERSION]]);
  assert(tg.edited.at(-1)!.text.startsWith("✅ Соглашение"));
  assert(tg.sent.at(-1)!.text.includes("базовую валюту"));

  // старая кнопка повторно — без второго вопроса про валюту после онбординга
  db.users[0].onboarded_at = "2026-10-15T10:01:00Z";
  const sent = tg.sent.length;
  await handleUpdate(cb("terms"), d);
  assertEquals(tg.sent.length, sent);
});

// ——— Platega: карта и СБП ———

class FakePlatega implements Platega {
  autopay = true;
  made: string[] = [];
  cancelled: string[] = [];
  fail = false;
  async createPayment(p: { orderId: string; amountRub: number; userName: string }) {
    if (this.fail) throw new Error("platega down");
    this.made.push(`pay:${p.orderId}:${p.amountRub}:${p.userName}`);
    return { transactionId: "tx-1", url: "https://pay.platega.io/?id=tx-1" };
  }
  async createSubscription(p: { amountRub: number }) {
    this.made.push(`sub:${p.amountRub}`);
    return { transactionId: "sub-1", url: "https://pay.platega.io/subscription/sub-1" };
  }
  async cancelSubscription(id: string) { this.cancelled.push(id); }
}

function cardSetup(stars = true) {
  const s = paySetup();
  const platega = new FakePlatega();
  return { ...s, platega, deps: { ...s.deps, pay: stars ? s.pay : undefined, platega, miniappUrl: "https://app.example/" } };
}

Deno.test("/pro with Platega: card buttons per plan, Stars in one row below", async () => {
  const { db, tg, deps } = cardSetup();
  onboarded(db);
  await handleUpdate(msg(ADMIN, { text: "/pro" }), deps);
  const m = tg.sent.at(-1)!;
  assertEquals(m.buttons!.slice(0, 3).map((r) => r.map((b) => b.callback_data)), [["card:month"], ["card:year"], ["card:lifetime"]]);
  assert(m.buttons![0][0].text.includes("280 ₽ + комиссия в месяц"));
  assert(m.text.includes("комиссия платёжной системы"));
  assert(m.buttons![1][0].text.includes("2 090 ₽") && m.buttons![1][0].text.includes("4 месяца в подарок"));
  assertEquals(m.buttons![3].map((b) => b.text), ["⭐ 150 · месяц", "⭐ 1100 · год", "⭐ 2200 · навсегда"]);
  assert(m.text.includes("автоплатёж по СБП"));
});

Deno.test("/pro with only Platega (Stars off) has no Stars row", async () => {
  const { db, tg, pay, deps } = cardSetup(false);
  onboarded(db);
  await handleUpdate(msg(ADMIN, { text: "/pro" }), deps);
  assertEquals(tg.sent.at(-1)!.buttons!.length, 3);
  assertEquals(pay.invoices, []);
  assert(!tg.sent.at(-1)!.text.includes("звёздами"));
});

Deno.test("card:year makes an order and sends a one-off Platega link", async () => {
  const { db, tg, platega, deps } = cardSetup();
  onboarded(db);
  await handleUpdate(cb("card:year"), deps);
  assertEquals(db.orders, [{ userId: "u-on", plan: "year", amount: 2090, kind: "payment", plategaId: "tx-1" }]);
  assertEquals(platega.made, ["pay:o1:2090:@me"]);
  const m = tg.sent.at(-1)!;
  assertEquals(m.buttons, [[{ text: "Оплатить 2 090 ₽ + комиссия", url: "https://pay.platega.io/?id=tx-1" }]]);
  assert(m.text.includes("комиссия платёжной системы"));
  assert(m.text.includes("https://app.example/terms.html"));
  assertEquals(db.rateCalls.includes("checkout"), true);
});

Deno.test("card:month starts the SBP autopay; with one running, it is refused and /pro offers to cancel", async () => {
  const { db, tg, platega, deps } = cardSetup();
  onboarded(db);
  await handleUpdate(cb("card:month"), deps);
  assertEquals(platega.made, ["sub:280"]);
  assertEquals(db.orders[0].kind, "subscription");
  assertEquals(tg.sent.at(-1)!.buttons, [[{ text: "Оформить — 280 ₽ + комиссия в месяц", url: "https://pay.platega.io/subscription/sub-1" }]]);

  db.sub = { status: "pro", pro_until: "2026-11-30T10:00", ai_left: null, ai_per_day: 3, autorenew: true };
  db.activeSub = "sub-1";
  await handleUpdate(cb("card:month"), deps);
  assertEquals(platega.made.length, 1);
  assert(tg.sent.at(-1)!.text.includes("уже подключён"));

  await handleUpdate(msg(ADMIN, { text: "/pro" }), deps);
  const m = tg.sent.at(-1)!;
  assert(m.text.includes("Pro до 30.11.2026 · автоплатёж по СБП"));
  assert(!m.buttons!.flat().some((b) => b.callback_data === "card:month"));
  assertEquals(m.buttons!.at(-1), [{ text: "Отключить автопродление", callback_data: "card:cancel" }]);

  await handleUpdate(cb("card:cancel"), deps);
  assertEquals(platega.cancelled, ["sub-1"]);
  assertEquals(db.cancelledSubs, ["sub-1"]);
  assert(tg.edited.at(-1)!.text.includes("Автопродление отключено") && tg.edited.at(-1)!.text.includes("30.11.2026"));
});

Deno.test("card: sold-out Founder, Platega failure and missing keys are answered, not thrown", async () => {
  const { db, tg, platega, deps } = cardSetup();
  onboarded(db);
  db.sub = { ...db.sub, founder_sold: 100 };
  await handleUpdate(cb("card:lifetime"), deps);
  assert(tg.sent.at(-1)!.text.includes("Founder закончились"));
  assertEquals(db.orders, []);

  platega.fail = true;
  await handleUpdate(cb("card:year"), deps);
  assert(tg.sent.at(-1)!.text.includes("Не получилось открыть оплату"));

  await handleUpdate(cb("card:year"), { ...deps, platega: undefined });
  assertEquals(tg.answerTexts.at(-1), "Оплата картой сейчас недоступна");
});

Deno.test("without autopay at Platega, /pro sells the month one-off and card:month sends a plain link", async () => {
  const { db, tg, platega, deps } = cardSetup();
  platega.autopay = false;
  onboarded(db);
  await handleUpdate(msg(ADMIN, { text: "/pro" }), deps);
  const m = tg.sent.at(-1)!;
  assertEquals(m.buttons![0][0].text, "💳 Pro · месяц — 280 ₽ + комиссия");
  assert(m.text.includes("без автопродления") && !m.text.includes("автоплатёж"));
  await handleUpdate(cb("card:month"), deps);
  // ник обновился из сообщения /pro
  assertEquals(platega.made, ["pay:o1:280:@friend"]);
  assertEquals(db.orders[0].kind, "payment");
  assertEquals(tg.sent.at(-1)!.buttons, [[{ text: "Оплатить 280 ₽ + комиссия", url: "https://pay.platega.io/?id=tx-1" }]]);
});
