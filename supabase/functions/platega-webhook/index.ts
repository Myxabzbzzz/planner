import { createClient } from "npm:@supabase/supabase-js@2";
import { telegramClient } from "../_shared/telegram.ts";
import { type Callback, type CallbackResult, handleWebhook } from "./handler.ts";

const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const merchantId = Deno.env.get("PLATEGA_MERCHANT_ID");
const secret = Deno.env.get("PLATEGA_SECRET");
if (!merchantId || !secret) throw new Error("PLATEGA_MERCHANT_ID / PLATEGA_SECRET are not set");

const deps = {
  merchantId,
  secret,
  tg: telegramClient(Deno.env.get("TELEGRAM_BOT_TOKEN")!),
  adminTgId: Number(Deno.env.get("ADMIN_TG_ID")),
  db: {
    async callback(c: Callback) {
      const { data, error } = await sb.rpc("platega_callback", {
        p_order: c.order, p_id: c.id, p_subscription: c.subscription, p_status: c.status,
        p_amount: c.amount, p_currency: c.currency, p_next_charge: c.nextCharge,
      });
      if (error) throw error;
      return data as CallbackResult | null;
    },
    async evidence(orderId: string) {
      const { data, error } = await sb.rpc("platega_evidence", { p_order: orderId });
      if (error) throw error;
      return data as Record<string, unknown> | null;
    },
  },
};

Deno.serve((req) => handleWebhook(req, deps));
