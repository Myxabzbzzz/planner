import { createClient } from "npm:@supabase/supabase-js@2";
import { supabaseApiDb } from "./db.ts";
import { handleApi } from "./handler.ts";
import { telegramClient } from "../_shared/telegram.ts";
import { plategaFromEnv } from "../_shared/platega.ts";

const botToken = Deno.env.get("TELEGRAM_BOT_TOKEN");
if (!botToken) throw new Error("TELEGRAM_BOT_TOKEN is not set");

const tg = telegramClient(botToken);
const deps = {
  db: supabaseApiDb(createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!)),
  botToken,
  // STARS_PAYMENTS=off — оставить только карту и СБП (Platega)
  pay: Deno.env.get("STARS_PAYMENTS") === "off" ? undefined : tg,
  platega: plategaFromEnv(),
  miniappUrl: Deno.env.get("MINIAPP_URL") ?? undefined,
  files: tg,
  calendarBase: `${Deno.env.get("SUPABASE_URL")}/functions/v1/calendar/`,
  nowSec: () => Math.floor(Date.now() / 1000),
};

Deno.serve((req) => handleApi(req, deps));
