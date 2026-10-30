import { createClient } from "npm:@supabase/supabase-js@2";
import { handleUpdate, RetryLater } from "./handlers.ts";
import { supabaseDb } from "./db.ts";
import { supabaseMenuDb } from "./menu_db.ts";
import { telegramClient } from "../_shared/telegram.ts";
import { plategaFromEnv } from "../_shared/platega.ts";

const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const tg = telegramClient(Deno.env.get("TELEGRAM_BOT_TOKEN")!);
const deps = {
  db: supabaseDb(sb),
  tg,
  // STARS_PAYMENTS=off — оставить только карту и СБП (Platega)
  pay: Deno.env.get("STARS_PAYMENTS") === "off" ? undefined : tg,
  platega: plategaFromEnv(),
  adminTgId: Number(Deno.env.get("ADMIN_TG_ID")),
  openAccess: Deno.env.get("OPEN_ACCESS") === "true",
  menu: supabaseMenuDb(sb),
  supabaseUrl: Deno.env.get("SUPABASE_URL")!,
  miniappUrl: Deno.env.get("MINIAPP_URL") ?? undefined,
};
const secret = Deno.env.get("TELEGRAM_WEBHOOK_SECRET")!;

Deno.serve(async (req) => {
  if (req.method !== "POST" || req.headers.get("x-telegram-bot-api-secret-token") !== secret) {
    return new Response("forbidden", { status: 403 });
  }
  const update = await req.json();
  try {
    await handleUpdate(update, deps);
  } catch (e) {
    console.error("update failed", update?.update_id, e);
    // оплату терять нельзя: пусть Telegram пришлёт её ещё раз
    if (e instanceof RetryLater) return new Response("retry", { status: 500 });
  }
  // В остальных случаях 200: иначе Telegram повторит апдейт, а идемпотентность внутри handleUpdate
  // отбросит повтор — и пользователь не получит вообще никакого ответа.
  return new Response("ok");
});
