import type { Db, Subscription, User } from "./db.ts";
import type { Button, Payments, Tg } from "../_shared/telegram.ts";
import { invoiceLinks, type Plan, planFromPayload, planNote, planPriceText, PLANS, plansOnSale, PRO_PITCH } from "../_shared/plans.ts";
import { type Platega, startCheckout, usesAutopay } from "../_shared/platega.ts";
import { MAX_VOICE_SEC, TOO_LONG_VOICE, TOO_MANY } from "../_shared/limits.ts";
import { fmtAmount } from "../_shared/money.ts";

import type { MenuDb } from "./menu_db.ts";
import { MENU_ROWS, menuKey } from "./keyboard.ts";
import { handleMenuButton, handleMenuCallback, handlePendingInput } from "./menu.ts";
import { renderSupport } from "./views.ts";

export type Deps = {
  db: Db;
  tg: Tg;
  adminTgId: number;
  menu: MenuDb;
  supabaseUrl: string;
  miniappUrl?: string;
  openAccess?: boolean; // любой, кто нажал /start, получает доступ (кроме закрытых через /deny)
  pay?: Payments; // счета в Telegram Stars; без него /pro честно говорит, что оплата недоступна
  platega?: Platega; // карта и СБП; ссылку на оплату ему же нужен miniappUrl (страница paid.html)
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const MENU_HINT = "Меню — внизу 👇";
const MAX_TEXT = 4000;

import { CURRENCIES } from "./currencies.ts";

export { CURRENCIES };

export const KIND_LABELS: Record<string, string> = {
  task: "☑️ Задача",
  event: "📅 Встреча",
  expense: "💸 Расход",
  income: "💰 Доход",
  note: "💡 Мысль",
  journal: "📔 Дневник",
  habit_done: "🔁 Привычка",
  habit_new: "➕ Новая привычка",
};

const NO_ACCESS = "Доступ по приглашению. Попроси владельца добавить тебя.";
const ASK_ACCESS: Button[][] = [[{ text: "✋ Запросить доступ", callback_data: "ask" }]];
const PRIVACY = [
  "🔒 Конфиденциальность",
  "",
  "Что храню: твой Telegram id, имя и ник; тексты сообщений и то, что из них разобрано, — дела, встречи, траты, заметки, привычки.",
  "Голосовые после распознавания удаляются — хранится только текст.",
  "Где: база в облаке Supabase; разбирает сообщения ИИ-модель на компьютере владельца бота. Сторонним ИИ-сервисам и рекламе данные не передаются.",
  "Удалённые записи стираются насовсем через 30 дней. В мини-приложении (Профиль → Аккаунт) можно выгрузить все данные или удалить аккаунт целиком.",
  "Чтобы пробный Pro выдавался один раз, после удаления аккаунта остаётся только хэш Telegram id — без имени и записей.",
].join("\n");
const doc = (miniappUrl: string, file: string) => new URL(file, miniappUrl).href;
const privacyText = (miniappUrl?: string) =>
  miniappUrl ? `${PRIVACY}\n\nПолностью: ${doc(miniappUrl, "privacy.html")}` : PRIVACY;
// юридические страницы лежат рядом с мини-приложением — их же просит платёжный сервис
const termsText = (miniappUrl?: string) =>
  miniappUrl
    ? [
      "📄 Условия",
      "",
      `Пользовательское соглашение: ${doc(miniappUrl, "terms.html")}`,
      `Тарифы и цены: ${doc(miniappUrl, "pricing.html")}`,
      `Политика конфиденциальности: ${doc(miniappUrl, "privacy.html")}`,
    ].join("\n")
    : "📄 Условия скоро появятся здесь.";

const RECEIPT_PRO = "🧾 Чек по фото — функция Pro: пришли фото, и я запишу трату с суммой, магазином и датой. " +
  "Текстом и голосом записывать можно и так.";

// редакция соглашения на terms.html: меняется вместе с текстом, чтобы было видно, что именно принято
export const TERMS_VERSION = "2026-10-15";

function termsPrompt(miniappUrl?: string): [string, Button[][]] {
  const text = [
    "👋 Привет! Это B&T Planner — планер, который сам раскладывает твои сообщения на дела, встречи, траты и заметки.",
    "",
    "Перед началом прочитай пользовательское соглашение и политику конфиденциальности. " +
    "Нажимая «Принимаю», ты соглашаешься с ними.",
    ...(miniappUrl ? [] : ["", "Тексты: /terms и /privacy"]),
  ].join("\n");
  const links: Button[][] = miniappUrl
    ? [[{ text: "📄 Соглашение", url: doc(miniappUrl, "terms.html") },
        { text: "🔒 Конфиденциальность", url: doc(miniappUrl, "privacy.html") }]]
    : [];
  return [text, [...links, [{ text: "✅ Принимаю", callback_data: "terms" }]]];
}

const CURRENCY_PICK = "Выбери базовую валюту — в ней будут все итоги и лимиты. Менять её потом непросто.\n\n" +
  "Как я храню твои данные — /privacy, условия и тарифы — /terms";

const SAVE_FAILED = "😵 Не смог принять запись — база не ответила. Пришли её, пожалуйста, ещё раз.";

const currencyButtons = (): Button[][] => [
  CURRENCIES.map((c) => ({ text: c, callback_data: `cur:${c}` })),
  [{ text: "Другая", callback_data: "cur:other" }],
];

const onboardedText = (code: string) =>
  `Готово! Базовая валюта — ${code}.\n\n` +
  "Теперь просто пиши или наговаривай голосовым всё подряд: " +
  "«завтра в 15 встреча с Андреем, потратил 30 000 на такси, не забыть оплатить интернет» — я сам разложу по разделам.";

// только при регистрации и только если пробный Pro правда выдан:
// у тех, кто был до подписки, Pro навсегда; при повторной регистрации после удаления аккаунта — Free
const TRIAL_NOTE = "\n\n🎁 7 дней Pro в подарок — голос и вопросы к ИИ без лимитов. Подробнее: /pro";
async function trialNote(userId: string, d: Deps): Promise<string> {
  try {
    return (await d.db.subscription(userId)).status === "trial" ? TRIAL_NOTE : "";
  } catch (e) {
    console.error("subscription failed", e);
    return "";
  }
}

const uname = (from: { username?: unknown }): string | null =>
  from.username ? String(from.username).toLowerCase() : null;

/** Апдейт не обработан, и терять его нельзя: вебхук отвечает ошибкой, Telegram пришлёт его снова. */
export class RetryLater extends Error {}

// deno-lint-ignore no-explicit-any
export async function handleUpdate(update: any, d: Deps): Promise<void> {
  // Оплата: звёзды уже списаны. Если отметить апдейт и упасть на зачислении, повтор от Telegram
  // отбросится как дубль, и Pro не включится. Поэтому оплату не отмечаем, а при сбое просим повтор;
  // от двойного зачисления защищает apply_payment по charge_id.
  if (update?.message?.successful_payment) {
    try {
      return await handleMessage(update.message, d);
    } catch (e) {
      throw new RetryLater("payment not applied", { cause: e });
    }
  }
  // #13: Telegram повторяет апдейт при таймауте вебхука — второй раз обрабатывать нельзя,
  // иначе пользователь получает два «Разбираю…» и трату записывает дважды.
  if (!(await d.db.recordUpdate(update?.update_id))) return;
  if (update.message) return await handleMessage(update.message, d);
  if (update.callback_query) return await handleCallback(update.callback_query, d);
  if (update.pre_checkout_query) return await handlePreCheckout(update.pre_checkout_query, d);
}

// ——— Подписка Pro: звёзды Telegram и Platega (карта, СБП) ———

const fmtDay = (local: string | null) => (local ? local.slice(0, 10).split("-").reverse().join(".") : "");

function statusLine(s: Subscription): string {
  if (s.status === "lifetime") return "Сейчас: Pro навсегда ⭐";
  if (s.status === "pro") return `Сейчас: Pro до ${fmtDay(s.pro_until)}${s.autorenew ? " · автоплатёж по СБП" : ""}`;
  if (s.status === "trial") return `Сейчас: пробный Pro до ${fmtDay(s.pro_until)}`;
  return `Сейчас: Free — сегодня осталось ${s.ai_left ?? 0} из ${s.ai_per_day} действий ИИ (голосовое или вопрос)`;
}

const rubText = (n: number) => `${n.toLocaleString("ru-RU").replace(/\s/g, " ")} ₽`;
// комиссию Platega платит покупатель (на странице оплаты 280 ₽ превращаются в ~304 ₽) — говорим об этом заранее
const FEE = " + комиссия";
const FEE_NOTE = "К цене картой и СБП добавляется комиссия платёжной системы — точную сумму покажет страница оплаты до подтверждения.";
const SHORT: Record<Plan, string> = { month: "месяц", year: "год", lifetime: "навсегда" };

async function sendPlans(user: User, chatId: number, d: Deps) {
  const s = await d.db.subscription(user.id);
  const head = `⭐ B&T Planner Pro\n${PRO_PITCH}\n\n${statusLine(s)}`;
  if (s.status === "lifetime") return void await d.tg.sendMessage(chatId, head);
  const card = !!(d.platega && d.miniappUrl);
  if (!d.pay && !card) return void await d.tg.sendMessage(chatId, `${head}\n\nОплата скоро появится.`);
  const sold = s.founder_sold ?? 0;
  const onSale = plansOnSale(sold);
  const terms = d.miniappUrl ? `\nОплачивая, ты принимаешь условия: ${doc(d.miniappUrl, "terms.html")}` : "";
  if (!card) {
    const links = await invoiceLinks(d.pay!, onSale);
    return void await d.tg.sendMessage(
      chatId,
      `${head}\n\nСейчас оплата звёздами Telegram, картой и СБП — скоро. Месяц продлевается сам, отменить можно в любой момент в настройках Telegram.` + terms,
      onSale.map((p) => {
        const note = planNote(p, sold);
        return [{ text: `${PLANS[p].title} — ${planPriceText(p)}${note ? ` · ${note}` : ""}`, url: links[p]! }];
      }),
    );
  }
  // вторая подписка списывала бы дважды — пока идёт автоплатёж, месяц картой не предлагаем
  const autopay = d.platega!.autopay;
  const rows: Button[][] = onSale.filter((p) => !(s.autorenew && usesAutopay(d.platega!, p))).map((p) => {
    const note = planNote(p, sold);
    return [{
      text: `💳 ${PLANS[p].title} — ${rubText(PLANS[p].rub)}${FEE}${usesAutopay(d.platega!, p) ? " в месяц" : ""}${note ? ` · ${note}` : ""}`,
      callback_data: `card:${p}`,
    }];
  });
  if (d.pay) {
    const links = await invoiceLinks(d.pay, onSale);
    rows.push(onSale.map((p) => ({ text: `⭐ ${PLANS[p].stars} · ${SHORT[p]}`, url: links[p]! })));
  }
  if (s.autorenew) rows.push([{ text: "Отключить автопродление", callback_data: "card:cancel" }]);
  await d.tg.sendMessage(
    chatId,
    `${head}\n\n` +
      (autopay
        ? "💳 Месяц — автоплатёж по СБП, отключить можно в любой момент здесь же. Год и «навсегда» — разовая оплата картой, СБП или SberPay."
        : "💳 Картой, СБП или SberPay — разовая оплата, без автопродления.") +
      ` ${FEE_NOTE}` +
      (d.pay ? "\n⭐ Или звёздами Telegram — нижний ряд; месяц звёздами продлевается сам, отменить — в настройках Telegram." : "") +
      terms,
    rows,
  );
}

const CARD_FAILED = "Не получилось открыть оплату — попробуй ещё раз через минуту. Если повторится, напиши в /support.";

// «💳 …» из /pro: заказ → ссылка Platega. Pro включит колбэк Platega, а не эта кнопка.
async function startCard(user: User, chatId: number, plan: Plan, d: Deps) {
  const s = await d.db.subscription(user.id);
  if (plan === "lifetime" && !plansOnSale(s.founder_sold ?? 0).includes(plan)) {
    return void await d.tg.sendMessage(chatId, "Места Founder закончились — открой /pro, там год и месяц.");
  }
  if (usesAutopay(d.platega!, plan) && s.autorenew) {
    return void await d.tg.sendMessage(chatId, "Автоплатёж уже подключён — Pro продлевается сам. Отключить — в /pro.");
  }
  let url: string;
  try {
    url = await startCheckout({
      createOrder: (u, p, amount, kind) => d.db.createPlategaOrder(u, p, amount, kind),
      attach: (order, id) => d.db.attachPlategaOrder(order, id),
    }, d.platega!, {
      userId: user.id, tgId: user.tg_id, userName: user.tg_username ? `@${user.tg_username}` : `tg:${user.tg_id}`,
      plan, miniappUrl: d.miniappUrl!,
    });
  } catch (e) {
    console.error("platega checkout failed", e);
    return void await d.tg.sendMessage(chatId, CARD_FAILED);
  }
  const price = `${rubText(PLANS[plan].rub)}${FEE}`;
  const terms = `\nОплачивая, ты принимаешь условия: ${doc(d.miniappUrl!, "terms.html")}`;
  if (usesAutopay(d.platega!, plan)) {
    return void await d.tg.sendMessage(chatId,
      `💳 ${PLANS[plan].title} — ${price} в месяц, автоплатёж по СБП.\n\n` +
        "На странице оплаты введи почту и подтверди подписку в приложении банка — на это 30 минут. " +
        "Pro включится сам после первого списания, дальше продлевается каждый месяц. Отключить — в /pro в любой момент.\n" +
        FEE_NOTE + terms,
      [[{ text: `Оформить — ${price} в месяц`, url }]]);
  }
  await d.tg.sendMessage(chatId,
    `💳 ${PLANS[plan].title} — ${price}, разово.\n\n` +
      "Оплата картой, СБП или SberPay на странице Platega, ссылка действует полчаса. Pro включится сам, как только платёж пройдёт.\n" +
      FEE_NOTE + terms,
    [[{ text: `Оплатить ${price}`, url }]]);
}

async function cancelAutorenew(user: User, chatId: number, messageId: number, d: Deps) {
  const id = await d.db.activePlategaSubscription(user.id);
  if (!id) return void await d.tg.editMessage(chatId, messageId, "Автоплатёж уже отключён.");
  try {
    await d.platega!.cancelSubscription(id);
  } catch (e) {
    console.error("platega cancel failed", e);
    return void await d.tg.sendMessage(chatId, "Не получилось отключить автоплатёж — попробуй ещё раз или напиши в /support.");
  }
  await d.db.markPlategaCancelled(id);
  const s = await d.db.subscription(user.id);
  await d.tg.editMessage(chatId, messageId,
    `Автопродление отключено — больше списаний не будет.${s.pro_until ? ` Pro работает до ${fmtDay(s.pro_until)}.` : ""}`);
}

// Telegram спрашивает перед списанием: счёт наш, сумма актуальная, человек известен.
// deno-lint-ignore no-explicit-any
async function handlePreCheckout(q: any, d: Deps) {
  if (!d.pay) return;
  const plan = planFromPayload(q.invoice_payload);
  const user = await d.db.findUser(q.from?.id);
  const ok = plan !== null && q.currency === "XTR" && q.total_amount === PLANS[plan].stars && user?.is_allowed === true;
  // ссылка на «навсегда» могла остаться в старом сообщении /pro, когда места уже кончились
  if (ok && plan === "lifetime" && !plansOnSale((await d.db.subscription(user!.id)).founder_sold ?? 0).includes(plan)) {
    return void await d.pay.answerPreCheckoutQuery(q.id, false, "Места Founder закончились — открой /pro, там год и месяц.");
  }
  await d.pay.answerPreCheckoutQuery(q.id, ok, ok ? undefined : "Не получилось оформить — открой /pro ещё раз.");
}

// Первая оплата и каждое автопродление приходят как successful_payment.
// deno-lint-ignore no-explicit-any
async function handlePaid(user: User, chatId: number, sp: any, d: Deps) {
  const plan = planFromPayload(sp.invoice_payload);
  if (!plan) {
    console.error("payment with unknown payload", sp.invoice_payload);
    return;
  }
  const until = sp.subscription_expiration_date ? new Date(sp.subscription_expiration_date * 1000).toISOString() : null;
  const applied = await d.db.applyPayment(user.id, String(sp.telegram_payment_charge_id), plan,
                                          Number(sp.total_amount), until, sp.is_recurring === true);
  if (!applied) return;  // повтор того же платежа
  const s = await d.db.subscription(user.id);
  const text = s.status === "lifetime"
    ? "⭐ Pro активен навсегда. Спасибо, что поддержал проект!"
    : sp.is_recurring && !sp.is_first_recurring
    ? `⭐ Pro продлён до ${fmtDay(s.pro_until)}.`
    : `⭐ Pro активен до ${fmtDay(s.pro_until)}. Спасибо!`;
  await d.tg.sendMessage(chatId, text);
}

// deno-lint-ignore no-explicit-any
async function handleMessage(msg: any, d: Deps) {
  if (msg.chat?.type !== "private" || !msg.from) return;
  const chatId: number = msg.chat.id;
  const username = uname(msg.from);
  const name = [msg.from.first_name, msg.from.last_name].filter(Boolean).join(" ");

  // поддержка — всем, даже без доступа и до соглашения; /paysupport Telegram требует от ботов с оплатой
  if (msg.text === "/support" || msg.text === "/paysupport") {
    const v = renderSupport();
    await d.tg.sendMessage(chatId, v.text, v.buttons);
    return;
  }

  let user = await d.db.findUser(msg.from.id);
  if (!user) {
    const isAdmin = msg.from.id === d.adminTgId;
    const allowed = isAdmin || d.openAccess === true || await d.db.claimInvite(msg.from.id, username);
    if (!allowed) {
      await d.tg.sendMessage(chatId, NO_ACCESS, d.adminTgId ? ASK_ACCESS : undefined);
      return;
    }
    user = await d.db.createUser({
      tg_id: msg.from.id,
      tg_username: username,
      name,
      is_allowed: true,
      is_admin: isAdmin,
    });
  } else {
    // #7: ник меняется, а в базе лежал старый — тогда /deny @ник не срабатывал
    await d.db.touchUser(msg.from.id, username, name);
  }
  if (!user.is_allowed) {
    await d.tg.sendMessage(chatId, NO_ACCESS, d.adminTgId ? ASK_ACCESS : undefined);
    return;
  }
  if (msg.successful_payment) return await handlePaid(user, chatId, msg.successful_payment, d);

  const text: string | undefined = msg.text;
  if (text && /^\/(allow|deny)\b/.test(text)) return await handleAdmin(user, chatId, text, d);
  if (text === "/privacy") {
    await d.tg.sendMessage(chatId, privacyText(d.miniappUrl));
    return;
  }
  if (text === "/terms") {
    await d.tg.sendMessage(chatId, termsText(d.miniappUrl));
    return;
  }

  // Без принятого соглашения дальше не идём: ни валюта, ни записи
  if (!user.terms_accepted_at) {
    const [prompt, buttons] = termsPrompt(d.miniappUrl);
    await d.tg.sendMessage(chatId, prompt, buttons);
    return;
  }

  if (!user.onboarded_at) {
    const code = text?.trim().toUpperCase();
    if (code && /^[A-Z]{3}$/.test(code)) {
      if (await d.db.knownCurrency(code)) {
        await d.db.onboard(user.id, code);
        const note = await trialNote(user.id, d);
        await d.tg.sendMessage(chatId, onboardedText(code) + note, undefined, { replyKeyboard: MENU_ROWS });
      } else {
        await d.tg.sendMessage(
          chatId,
          `Не знаю валюту ${code}. Выбери из списка или пришли трёхбуквенный код (например, GBP).`,
          currencyButtons(),
        );
      }
      return;
    }
    await d.tg.sendMessage(chatId, CURRENCY_PICK, currencyButtons());
    return;
  }

  if ((text === "/start" || text === "/menu") && user.pending_action) await d.menu.setPending(user.id, null);
  if (text === "/start") {
    await d.tg.sendMessage(chatId, onboardedText(user.base_currency!), undefined, { replyKeyboard: MENU_ROWS });
    return;
  }
  if (text === "/pro") return await sendPlans(user, chatId, d);
  if (text === "/menu") {
    await d.tg.sendMessage(chatId, MENU_HINT, undefined, { replyKeyboard: MENU_ROWS });
    return;
  }
  const key = menuKey(text);
  if (key) return await handleMenuButton(user, chatId, key, d);
  if (text && !text.startsWith("/") && await handlePendingInput(user, chatId, text, d)) return;

  let payload: { source: "text" | "voice" | "photo"; text?: string; audio_ref?: string; image_ref?: string };
  // фото чека: самое крупное из размеров Telegram, или картинка, присланная файлом
  const image: string | undefined = msg.photo?.at(-1)?.file_id ??
    (String(msg.document?.mime_type ?? "").startsWith("image/") ? msg.document.file_id : undefined);
  if (image) {
    const s = await d.db.subscription(user.id).catch(() => null);
    if (s && s.status === "free") {
      await d.tg.sendMessage(chatId, RECEIPT_PRO, [[{ text: "⭐ Pro", callback_data: "pro" }]]);
      return;
    }
    const caption = typeof msg.caption === "string" && msg.caption.trim() ? msg.caption.slice(0, MAX_TEXT) : undefined;
    payload = { source: "photo", image_ref: image, ...(caption ? { text: caption } : {}) };
  } else if (msg.voice) payload = { source: "voice", audio_ref: msg.voice.file_id };
  // #38: в inbox из чата текст уходил без ограничения длины, в отличие от capture и api
  else if (text && !text.startsWith("/")) payload = { source: "text", text: text.slice(0, MAX_TEXT) };
  else {
    await d.tg.sendMessage(chatId, "Пришли текст, голосовое или фото чека.");
    return;
  }

  if (msg.voice && Number(msg.voice.duration) > MAX_VOICE_SEC) {
    await d.tg.sendMessage(chatId, TOO_LONG_VOICE);
    return;
  }
  // очередь на ноутбуке одна на всех: без лимита один человек задержит разбор у остальных
  if (!await d.db.rateLimit(user.id, payload.source === "text" ? "inbox" : "audio")) {
    await d.tg.sendMessage(chatId, TOO_MANY);
    return;
  }

  // #12: ack уходил ДО вставки в inbox, и при сбое базы пользователь навсегда
  // оставался с «⏳ Разбираю…» без записи и без ошибки. Теперь сначала запись.
  let inboxId: string;
  try {
    inboxId = await d.db.createInbox({ user_id: user.id, ...payload, reply_chat_id: chatId });
  } catch (e) {
    console.error("createInbox failed", e);
    await d.tg.sendMessage(chatId, SAVE_FAILED);
    return;
  }
  const online = await d.db.workerOnline().catch(() => true);
  const ack = await d.tg.sendMessage(
    chatId,
    online ? "⏳ Разбираю…" : await offlineAck(user.id, d),
    [[{ text: "🚫 Отменить", callback_data: `cxl:${inboxId}` }]],
  );
  // привязываем ack к записи отдельным шагом: если он не долетел, запись всё равно есть
  await d.db.setInboxReply(inboxId, ack.message_id).catch((e) => console.error("setInboxReply failed", e));
}

async function handleAdmin(user: User, chatId: number, text: string, d: Deps) {
  if (!user.is_admin) {
    await d.tg.sendMessage(chatId, "Команда только для владельца.");
    return;
  }
  const [cmd, arg] = text.trim().split(/\s+/);
  if (!arg) {
    await d.tg.sendMessage(chatId, "Формат: /allow @username или /allow 123456789 (Telegram id)");
    return;
  }
  // #7: id надёжнее ника — ник переиспользуется, id нет
  const asId = /^\d{5,}$/.test(arg) ? Number(arg) : undefined;
  const username = asId ? null : arg.replace(/^@/, "").toLowerCase();
  const who = asId ? `id ${asId}` : `@${username}`;
  if (cmd === "/allow") {
    await d.db.invite(username, asId);
    await d.tg.sendMessage(
      chatId,
      username
        ? `✅ @${username} может зайти — приглашение на один вход и на 7 дней.`
        : `✅ ${who} может пользоваться ботом.`,
    );
  } else {
    const n = await d.db.revoke(username, asId);
    await d.tg.sendMessage(chatId, n > 0 ? `⛔️ Доступ ${who} закрыт.` : `${who} и так без доступа.`);
  }
}

// deno-lint-ignore no-explicit-any
async function handleCallback(cq: any, d: Deps) {
  const chatId: number | undefined = cq.message?.chat?.id;
  const messageId: number | undefined = cq.message?.message_id;
  const user = await d.db.findUser(cq.from.id);

  // #26: человек без доступа упирался в тупик, а владелец об этом не узнавал
  if (cq.data === "ask") {
    await d.tg.answerCallback(cq.id, "Отправил владельцу");
    if (!d.adminTgId) return;
    const who = uname(cq.from);
    const title = [cq.from.first_name, cq.from.last_name].filter(Boolean).join(" ") || "Без имени";
    await d.tg.sendMessage(
      d.adminTgId,
      `✋ Просит доступ: ${title}${who ? ` (@${who})` : ""}, id ${cq.from.id}`,
      [[{ text: "✅ Разрешить", callback_data: `inv:${cq.from.id}` }]],
    );
    if (chatId !== undefined) {
      await d.tg.sendMessage(chatId, "Передал владельцу — напишу, как только он откроет доступ.");
    }
    return;
  }

  if (!user || !user.is_allowed || chatId === undefined || messageId === undefined) {
    await d.tg.answerCallback(cq.id, "Нет доступа");
    return;
  }
  if (cq.data === "pro") {
    await d.tg.answerCallback(cq.id);
    return await sendPlans(user, chatId, d);
  }
  if (cq.data === "terms") {
    await d.db.acceptTerms(user.id, TERMS_VERSION);
    await d.tg.answerCallback(cq.id, "Спасибо!");
    await d.tg.editMessage(chatId, messageId, "✅ Соглашение и политика конфиденциальности приняты. Тексты всегда здесь: /terms");
    // повторное нажатие на старую кнопку не должно второй раз спрашивать валюту
    if (!user.onboarded_at) await d.tg.sendMessage(chatId, CURRENCY_PICK, currencyButtons());
    return;
  }
  const [action, ...rest] = String(cq.data ?? "").split(":");

  if (action === "card") {
    if (!d.platega || !d.miniappUrl) return void await d.tg.answerCallback(cq.id, "Оплата картой сейчас недоступна");
    if (rest[0] === "cancel") {
      await d.tg.answerCallback(cq.id);
      return await cancelAutorenew(user, chatId, messageId, d);
    }
    const plan = rest[0];
    if (!(plan && Object.hasOwn(PLANS, plan))) return void await d.tg.answerCallback(cq.id);
    if (!await d.db.rateLimit(user.id, "checkout")) return void await d.tg.answerCallback(cq.id, "Подожди пару минут");
    await d.tg.answerCallback(cq.id, "Открываю оплату…");
    return await startCard(user, chatId, plan as Plan, d);
  }

  if (action === "inv") {
    if (!user.is_admin) {
      await d.tg.answerCallback(cq.id, "Только для владельца");
      return;
    }
    // id пришёл из нашей же кнопки, так что хватает проверки «это цифры»
    const tgId = /^\d{1,18}$/.test(rest[0] ?? "") ? Number(rest[0]) : null;
    if (tgId === null) {
      await d.tg.answerCallback(cq.id);
      return;
    }
    await d.db.invite(null, tgId);
    await d.tg.answerCallback(cq.id, "Доступ открыт");
    await d.tg.editMessage(chatId, messageId, `✅ Доступ открыт: id ${tgId}`);
    await d.tg.sendMessage(tgId, "✅ Доступ открыт! Нажми /start — и можно наговаривать всё подряд.")
      .catch(() => {});
    return;
  }

  if (action === "cur") {
    const code = rest[0];
    if (user.onboarded_at) {
      await d.tg.answerCallback(cq.id, "Валюта уже выбрана");
      return;
    }
    await d.tg.answerCallback(cq.id);
    if (code === "other") {
      await d.tg.sendMessage(chatId, "Пришли трёхбуквенный код валюты, например GBP.");
      return;
    }
    if (!CURRENCIES.includes(code)) return;
    await d.db.onboard(user.id, code);
    await d.tg.editMessage(chatId, messageId, onboardedText(code) + await trialNote(user.id, d));
    await d.tg.sendMessage(chatId, MENU_HINT, undefined, { replyKeyboard: MENU_ROWS });
    return;
  }

  if (action === "rp") {
    if (!UUID_RE.test(rest[0] ?? "")) {
      await d.tg.answerCallback(cq.id, "Уже неактуально");
      return;
    }
    const r = await d.db.recordRegular(user.id, rest[0]);
    if (!r) {
      await d.tg.answerCallback(cq.id, "Этот платёж больше не отслеживается");
      return;
    }
    await d.tg.answerCallback(cq.id, r.created ? "Записал" : "Уже записано");
    await d.tg.editMessage(chatId, messageId, `💸 Записал: ${r.title} — ${fmtAmount(Number(r.amount), r.base_currency)}`);
    return;
  }

  if (action === "del") {
    // #38: невалидный UUID ронял хендлер, и кнопка крутилась до таймаута
    if (!UUID_RE.test(rest[0] ?? "")) {
      await d.tg.answerCallback(cq.id, "Уже неактуально");
      return;
    }
    const n = await d.db.deleteRecords(user.id, rest[0]);
    await d.tg.answerCallback(cq.id);
    // Кнопка «Удалить всё» сносит сразу все записи одного сообщения и висит
    // под каждой старой сводкой — поэтому к ней нужен путь назад.
    await d.tg.editMessage(
      chatId,
      messageId,
      n > 0 ? `🗑 Удалено записей: ${n}.` : "Нечего удалять.",
      n > 0 ? [[{ text: "↩️ Вернуть", callback_data: `undel:${rest[0]}` }]] : undefined,
    );
    return;
  }

  if (action === "undel") {
    if (!UUID_RE.test(rest[0] ?? "")) {
      await d.tg.answerCallback(cq.id, "Уже неактуально");
      return;
    }
    const n = await d.db.restoreRecords(user.id, rest[0]);
    await d.tg.answerCallback(cq.id, n > 0 ? "Вернул" : "Возвращать нечего");
    await d.tg.editMessage(chatId, messageId, n > 0 ? `↩️ Вернул записей: ${n}.` : "Возвращать уже нечего.");
    return;
  }

  // #11: «не получилось разобрать» перестало быть тупиком
  if (action === "rtx") {
    if (!UUID_RE.test(rest[0] ?? "")) {
      await d.tg.answerCallback(cq.id, "Уже неактуально");
      return;
    }
    if (!(await d.db.retryInbox(user.id, rest[0]))) {
      await d.tg.answerCallback(cq.id, "Эта запись уже не в ошибке");
      return;
    }
    await d.tg.answerCallback(cq.id, "Пробую снова");
    const online = await d.db.workerOnline().catch(() => true);
    await d.tg.editMessage(chatId, messageId, online ? "⏳ Пробую разобрать снова…" : "⏳ Разберу, когда ИИ проснётся.");
    return;
  }

  // #10: отправленное можно отменить — и из ack, и из зависшего уточнения
  if (action === "cxl") {
    if (!UUID_RE.test(rest[0] ?? "")) {
      await d.tg.answerCallback(cq.id, "Уже неактуально");
      return;
    }
    if (!(await d.db.cancelInbox(user.id, rest[0]))) {
      await d.tg.answerCallback(cq.id, "Уже разобрано — отменять нечего");
      return;
    }
    await d.tg.answerCallback(cq.id, "Убрал");
    await d.tg.editMessage(chatId, messageId, "🚫 Запись убрана, разбирать не буду.");
    return;
  }

  if (action === "rv") {
    const [inboxId = "", idxStr, choice = ""] = rest;
    if (!UUID_RE.test(inboxId) || (choice !== "drop" && !Object.hasOwn(KIND_LABELS, choice))) {
      await d.tg.answerCallback(cq.id);
      return;
    }
    const ok = await d.db.resolveReview(user.id, inboxId, Number(idxStr), choice);
    if (!ok) {
      await d.tg.answerCallback(cq.id, "Уже обработано или идёт разбор — попробуй через пару секунд");
      return;
    }
    await d.tg.answerCallback(cq.id);
    await d.tg.editMessage(chatId, messageId, await resolvedText(choice === "drop" ? null : KIND_LABELS[choice], d));
    return;
  }

  if (action === "rt") {
    const [inboxId = "", idxStr, choice = ""] = rest;
    if (!UUID_RE.test(inboxId) || !/^(([01]\d|2[0-3])[0-5]\d|none|drop)$/.test(choice)) {
      await d.tg.answerCallback(cq.id);
      return;
    }
    const ok = await d.db.resolveTime(user.id, inboxId, Number(idxStr), choice);
    if (!ok) {
      await d.tg.answerCallback(cq.id, "Уже обработано или идёт разбор — попробуй через пару секунд");
      return;
    }
    await d.tg.answerCallback(cq.id);
    const label = choice === "drop"
      ? null
      : choice === "none"
      ? "☑️ без времени"
      : `📅 ${choice.slice(0, 2)}:${choice.slice(2)}`;
    await d.tg.editMessage(chatId, messageId, await resolvedText(label, d));
    return;
  }

  if (await handleMenuCallback(user, cq, action, rest, d)) return;
  await d.tg.answerCallback(cq.id);
}

// #10: пока ИИ спит, очередь была невидимой — человек не знал, сколько уже накопилось
async function offlineAck(userId: string, d: Deps): Promise<string> {
  const base = "⏳ Принял, разберу, когда ИИ проснётся.";
  try {
    const q = await d.db.queue(userId);
    return q.waiting > 1 ? `${base}\nВ очереди уже ${q.waiting} — ничего не потеряется.` : base;
  } catch (e) {
    console.error("queue lookup failed", e);
    return base;
  }
}

// #5: «Принял: 📅 Встреча» звучало как «записано», хотя resolve_review только ставит
// status='pending' — запись создаёт воркер. Пока он не ответил, честно пишем «записываю».
async function resolvedText(label: string | null, d: Deps): Promise<string> {
  if (label === null) return "🗑 Пропущено.";
  const online = await d.db.workerOnline().catch(() => true);
  return online ? `Принял: ${label} — записываю…` : `Принял: ${label} — запишу, когда ИИ проснётся.`;
}
