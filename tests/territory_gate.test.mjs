/**
 * HO-032 territory gate. Runs the REAL handlers of create-checkout-session.mjs and territory-check.mjs with
 * global fetch replaced, so nothing reaches Xano or Stripe and no key is needed:
 *   node tests/territory_gate.test.mjs
 * Each refusal has a control that must pass through to Stripe.
 */
process.env.STRIPE_SECRET_KEY = "sk_test_dummy_never_sent";
const XANO = "https://xstb-yctn-kvma.n7d.xano.io/api:TCdxZ6gE/territory/check?ein=";
const TABLE = { "840820308": "call_request", "201122039": "card" };
let stripeCalls = 0, xanoCalls = 0, xanoDown = false, sent;
let unexpectedRequests = 0;
globalThis.fetch = async (url, opts = {}) => {
  url = String(url);
  if (url.startsWith(XANO)) {
    xanoCalls++;
    if (xanoDown) throw new Error("network down");
    const ein = url.slice(XANO.length);
    const route = TABLE[ein] || "card";
    return new Response(JSON.stringify({ ein, route, band: route === "call_request" ? "over_5m" : "1m_to_5m" }));
  }
  if (url.startsWith("https://api.stripe.com/v1/checkout/sessions") && (opts.method || "GET") === "POST") {
    stripeCalls++;
    sent = new URLSearchParams(opts.body);
    return Response.json({ id: "cs_test_fake", client_secret: "secret_fake" });
  }
  unexpectedRequests++;
  throw new Error("unexpected fetch " + url);
};
const { default: checkout } = await import("../netlify/functions/create-checkout-session.mjs");
const { default: gate } = await import("../netlify/functions/territory-check.mjs");
const post = async (h, body) => {
  const r = await h(new Request("https://sharke.ai/x", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }));
  return r.json();
};
let fail = 0;
const check = (n, ok, d = "") => { console.log(`${ok ? "PASS" : "FAIL"} | ${n}${ok ? "" : " -> " + d}`); if (!ok) fail++; };

let s0 = stripeCalls;
let r = await post(checkout, { plan: "gfvc", ein: "84-0820308" });
check("over $5M: checkout refuses with the call route", r.error === "TERRITORY_CALL_REQUEST" && r.route === "call_request" && stripeCalls === s0, JSON.stringify(r));
r = await post(checkout, { plan: "self_serve", tier: "one_to_three_m" });
check("no EIN and no tick: refused", r.error === "EIN_REQUIRED" && stripeCalls === s0, JSON.stringify(r));
r = await post(checkout, { plan: "dfy", tier: "invalid", ein: "201122039" });
check("an invalid dfy tier is still refused before territory", r.error === "Invalid tier", JSON.stringify(r));
s0 = stripeCalls;
r = await post(checkout, { plan: "gfvc", ein: "20-1122039" });
check("control: $3.8M EIN reaches Stripe", r.clientSecret === "secret_fake" && stripeCalls === s0 + 1, JSON.stringify(r));
check("the verified EIN travels on the session, without the dash", sent.get("metadata[ein]") === "201122039");
check("the Assessment still accepts member promotions", sent.get("allow_promotion_codes") === "true");
r = await post(checkout, { plan: "gfvc", no_ein: true });
check("control: ticked no EIN reaches Stripe", r.clientSecret === "secret_fake", JSON.stringify(r));
check("no EIN never reuses the previous organization's number", !sent.has("metadata[ein]"));
for (const plan of [{ plan: "dfy", tier: "half" }, { plan: "self_serve", tier: "over_3m" }]) {
  const before = stripeCalls;
  r = await post(checkout, { ...plan, ein: "840820308", no_ein: true, credit_session: "cs_test_demo39" });
  check(plan.plan + ": the server refuses even with a conflicting tick or credit", r.route === "call_request" && stripeCalls === before);
  r = await post(checkout, { ...plan, ein: "201122039", s: "test", v: "visit" });
  check(plan.plan + ": accepted EIN keeps the chosen tier and attribution",
    stripeCalls === before + 1 && sent.get("metadata[tier]") === plan.tier &&
    sent.get("metadata[ein]") === "201122039" && sent.get("metadata[src]") === "test" && sent.get("metadata[vid]") === "visit");
}
const beforeInvalid = [stripeCalls, xanoCalls];
for (const invalid of [{ ein: "12abc3456789" }, { ein: "123" }, { no_ein: "true" }]) {
  const answer = await post(checkout, { plan: "gfvc", ...invalid });
  check("invalid answer refused on both endpoints", answer.error === "EIN_REQUIRED" && (await post(gate, invalid)).error === "EIN_REQUIRED");
}
check("invalid answers trigger no external lookup", stripeCalls === beforeInvalid[0] && xanoCalls === beforeInvalid[1]);
xanoDown = true;
r = await post(checkout, { plan: "gfvc", ein: "840820308" });
check("lookup down: the sale goes through", r.clientSecret === "secret_fake", JSON.stringify(r));
xanoDown = false;
const x0 = xanoCalls;
r = await post(checkout, { warm: true });
check("warm ping makes no lookup", r.ok === true && xanoCalls === x0, JSON.stringify(r));
r = await post(gate, { ein: "840820308" });
check("gate: over $5M -> call_request", r.route === "call_request", JSON.stringify(r));
r = await post(gate, { ein: "201122039" });
check("gate: $3.8M -> card", r.route === "card" && r.ein === "201122039", JSON.stringify(r));
r = await post(gate, { ein: "12" });
check("gate: short EIN, no tick -> EIN_REQUIRED", r.error === "EIN_REQUIRED", JSON.stringify(r));
r = await post(gate, { no_ein: true });
check("gate: no EIN ticked -> card", r.route === "card", JSON.stringify(r));
check("no credit or payment lookup before the territory check", unexpectedRequests === 0);
console.log(fail ? `${fail} FAILED` : "all cases pass");
process.exit(fail ? 1 : 0);
