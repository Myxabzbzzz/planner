import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1";
import { type OrderStore, type Platega, plategaClient, sameSecret, startCheckout } from "./platega.ts";

function recordingFetch(response: unknown, status = 200) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchFn = ((url: string, init: RequestInit) => {
    calls.push({ url, init });
    return Promise.resolve(new Response(JSON.stringify(response), { status }));
  }) as unknown as typeof fetch;
  return { calls, fetchFn };
}

Deno.test("platega: a one-off payment lets the payer choose the method and carries our order id", async () => {
  const { calls, fetchFn } = recordingFetch({ transactionId: "tx-1", status: "PENDING", url: "https://pay.platega.io/?id=1", expiresIn: "00:15:00", rate: 1 });
  const c = await plategaClient("m-1", "s-1", fetchFn).createPayment({
    amountRub: 2090, description: "B&T Planner Pro · год", orderId: "o-1",
    returnUrl: "https://app/paid.html", failedUrl: "https://app/paid.html?failed=1", tgId: 7, userName: "@me",
  });
  assertEquals(c, { transactionId: "tx-1", url: "https://pay.platega.io/?id=1" });
  assertEquals(calls[0].url, "https://app.platega.io/v2/transaction/process");
  const h = calls[0].init.headers as Record<string, string>;
  assertEquals([h["X-MerchantId"], h["X-Secret"]], ["m-1", "s-1"]);
  const body = JSON.parse(calls[0].init.body as string);
  assertEquals(body.paymentMethod, undefined);
  assertEquals(body.paymentDetails, { amount: 2090, currency: "RUB" });
  assertEquals([body.payload, body.orderId], ["o-1", "o-1"]);
  assertEquals(body.metadata, { userId: "7", userName: "@me" });
});

Deno.test("platega: a subscription is a monthly SBP autopay, its redirect is the link", async () => {
  const { calls, fetchFn } = recordingFetch({ paymentMethod: "Subscription", transactionId: "sub-1", redirect: "https://pay.platega.io/subscription/sub-1", status: "PENDING", merchantId: "m-1" });
  const p = plategaClient("m-1", "s-1", fetchFn);
  assertEquals(await p.createSubscription({ amountRub: 280, description: "x" }), { transactionId: "sub-1", url: "https://pay.platega.io/subscription/sub-1" });
  const body = JSON.parse(calls[0].init.body as string);
  assertEquals(calls[0].url, "https://app.platega.io/transaction/process");
  assertEquals(body.paymentMethod, 6);
  assertEquals(body.paymentDetails, { amount: 280, currency: "RUB", interval: 3, intervalCount: 1 });
  await p.cancelSubscription("sub-1");
  assertEquals([calls[1].url, calls[1].init.method], ["https://app.platega.io/subscription/sub-1/cancel", "POST"]);
});

Deno.test("platega: an error keeps the traceId for their support but never the secret", async () => {
  const { fetchFn } = recordingFetch({ code: "Auth:GEN_1001", message: "bad", traceId: "tr-9" }, 401);
  const e = await assertRejects(() => plategaClient("m", "very-secret", fetchFn).cancelSubscription("s"));
  assert((e as Error).message.includes("tr-9"));
  assert(!(e as Error).message.includes("very-secret"));
});

Deno.test("sameSecret compares whole strings only", () => {
  assert(sameSecret("abc", "abc"));
  assert(!sameSecret("abd", "abc"));
  assert(!sameSecret("ab", "abc"));
  assert(!sameSecret("abcd", "abc"));
  assert(!sameSecret(null, "abc"));
  assert(!sameSecret("", "abc"));
});

function fakes(attachFails = false, autopay = true) {
  const orders: Array<[string, string, number, string]> = [];
  const attached: Array<[string, string]> = [];
  const store: OrderStore = {
    createOrder: (u, p, a, k) => (orders.push([u, p, a, k]), Promise.resolve(`o${orders.length}`)),
    attach: (o, id) => attachFails ? Promise.reject(new Error("db down")) : (attached.push([o, id]), Promise.resolve()),
  };
  const made: string[] = [];
  const platega: Platega = {
    autopay,
    createPayment: (p) => (made.push(`pay:${p.orderId}:${p.amountRub}:${p.returnUrl}`), Promise.resolve({ transactionId: "tx", url: "https://pay/tx" })),
    createSubscription: (p) => (made.push(`sub:${p.amountRub}`), Promise.resolve({ transactionId: "sub", url: "https://pay/sub" })),
    cancelSubscription: () => Promise.resolve(),
  };
  return { orders, attached, made, store, platega };
}

const who = { userId: "u1", tgId: 7, userName: "@me", miniappUrl: "https://app.example" };

Deno.test("startCheckout: month is a subscription, year a one-off payment with prices from plans", async () => {
  const f = fakes();
  assertEquals(await startCheckout(f.store, f.platega, { ...who, plan: "month" }), "https://pay/sub");
  assertEquals(await startCheckout(f.store, f.platega, { ...who, plan: "year" }), "https://pay/tx");
  assertEquals(f.orders, [["u1", "month", 280, "subscription"], ["u1", "year", 2090, "payment"]]);
  assertEquals(f.attached, [["o1", "sub"], ["o2", "tx"]]);
  assertEquals(f.made, ["sub:280", "pay:o2:2090:https://app.example/paid.html"]);
});

Deno.test("startCheckout: a payment survives a failed attach (payload finds it), a subscription does not", async () => {
  const f = fakes(true);
  assertEquals(await startCheckout(f.store, f.platega, { ...who, plan: "year" }), "https://pay/tx");
  await assertRejects(() => startCheckout(f.store, f.platega, { ...who, plan: "month" }));
});

Deno.test("startCheckout: without autopay at Platega the month is a one-off 30-day payment", async () => {
  const f = fakes(false, false);
  assertEquals(await startCheckout(f.store, f.platega, { ...who, plan: "month" }), "https://pay/tx");
  assertEquals(f.orders, [["u1", "month", 280, "payment"]]);
  assertEquals(plategaClient("m", "s").autopay, false);
});
