/**
 * D493 TechSoup member price: create the two coupons and a batch of single-use codes.
 * The same path serves association members (STATUS line 18, prepared 2026-12-15): add the sponsor.
 *
 *   node tests/create_techsoup_codes.mjs test 5     (sandbox, safe, run this first)
 *   node tests/create_techsoup_codes.mjs live 25    (real Stripe config, Collin's yes, STATUS line 5)
 *   node tests/create_techsoup_codes.mjs test 50 nycon   (one shared code, NYCON39, good for 50)
 *   node tests/create_techsoup_codes.mjs live 50 nycon   (Collin's yes on line 18; also pano, gcn)
 *
 * What it makes (idempotent by id, so a re-run never doubles a coupon):
 *   TECHSOUP_MEMBER_39  $40.00 off, once: the $79 Assessment checks out at $39 (D493).
 *   GFVA_CREDIT_39      $39.00 off the first grant team month, once: the credit is what the
 *                       member paid (D340). create-checkout-session applies it only against a
 *                       Stripe session it has verified as a PAID gfvc session of exactly $39.
 *   N promotion codes   on TECHSOUP_MEMBER_39, max_redemptions 1 each, written to
 *                       techsoup_codes_<mode>_<date>.csv for TechSoup to hand one to each verified
 *                       member. One code, one purchase: with TechSoup's one-per-organization check,
 *                       that is the D341 limit.
 *   For an association: its own $40-off coupon (<SPONSOR>_MEMBER_39, named so the checkout says
 *                       whose member price it is) and ONE shared code good for N purchases, for the
 *                       association's members-only page, the way associations post member discounts.
 *                       The code's prefix tells fulfilment the order's channel. One per organization
 *                       is checked by EIN at intake, as the listing says.
 *
 * Only the Assessment checkout accepts codes (allow_promotion_codes is set for plan gfvc alone),
 * so a code cannot discount a subscription. Creating coupons and codes moves no money.
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..", "..");
const MODE = (process.argv[2] || "").toLowerCase();
const COUNT = Number(process.argv[3] || 0);
const SPONSOR = (process.argv[4] || "techsoup").toLowerCase();

// The coupon name is what the member sees on the checkout. GFVA_CREDIT_39 is shared: the
// checkout function credits any paid $39 Assessment, whoever the sponsor was.
const SPONSORS = {
  techsoup: { coupon: "TECHSOUP_MEMBER_39", name: "TechSoup member price", prefix: "TS39", shared: false },
  nycon: { coupon: "NYCON_MEMBER_39", name: "NYCON member price", prefix: "NYCON39", shared: true },
  pano: { coupon: "PANO_MEMBER_39", name: "PANO member price", prefix: "PANO39", shared: true },
  gcn: { coupon: "GCN_MEMBER_39", name: "Georgia Center for Nonprofits member price", prefix: "GCN39", shared: true },
};
const SP = SPONSORS[SPONSOR];

if (!["test", "live"].includes(MODE) || !Number.isInteger(COUNT) || COUNT < 1 || COUNT > 200 || !SP) {
  console.error("usage: node tests/create_techsoup_codes.mjs <test|live> <count 1..200> [techsoup|nycon|pano|gcn]");
  process.exit(2);
}

const env = fs.readFileSync(path.join(ROOT, ".env"), "utf8");
const pick = (name) => (env.match(new RegExp("^" + name + "=(.*)$", "m")) || [])[1]
  ?.trim().replace(/^["']|["']$/g, "");

let key;
if (MODE === "test") {
  key = pick("STRIPE_TEST_KEY");
  if (!key?.startsWith("sk_test_")) { console.error("FATAL: no sk_test_ key."); process.exit(2); }
} else {
  key = pick("STRIPE_SECRET_KEY") || pick("STRIPE_LIVE_KEY");
  if (!key?.startsWith("sk_live_")) {
    console.error("FATAL: no sk_live_ key on this box. In the Stripe dashboard instead:");
    console.error(`  Coupons > New: id ${SP.coupon}, name "${SP.name}", amount off $40.00 USD, duration Once`);
    console.error('  Coupons > New: id GFVA_CREDIT_39, name "Assessment credit", amount off $39.00 USD, duration Once');
    console.error(SP.shared
      ? `  ${SP.coupon} > Promotion codes > New: code ${SP.prefix}, limit to ${COUNT} redemptions`
      : `  ${SP.coupon} > Promotion codes > New: limit to 1 redemption, one per member`);
    process.exit(2);
  }
}

async function stripe(pathname, params, method = "GET") {
  const opts = { method, headers: { Authorization: "Bearer " + key } };
  if (params) {
    opts.body = new URLSearchParams(params).toString();
    opts.headers["Content-Type"] = "application/x-www-form-urlencoded";
  }
  const r = await fetch("https://api.stripe.com/v1/" + pathname, opts);
  return { status: r.status, json: await r.json() };
}

async function ensureCoupon(id, amountOff, name) {
  const got = await stripe(`coupons/${id}`);
  if (got.status === 200) {
    const c = got.json;
    const ok = c.amount_off === amountOff && c.currency === "usd" && c.duration === "once" && c.valid;
    console.log(`${ok ? "PASS" : "FAIL"} | ${id} already exists: amount_off=${c.amount_off} duration=${c.duration} valid=${c.valid}`);
    if (!ok) process.exit(1);
    return;
  }
  const made = await stripe("coupons", { id, amount_off: String(amountOff), currency: "usd", duration: "once", name }, "POST");
  if (made.status >= 400) { console.log(`FAIL | ${id}: ${JSON.stringify(made.json).slice(0, 300)}`); process.exit(1); }
  console.log(`PASS | ${id} created: amount_off=${made.json.amount_off} duration=${made.json.duration}`);
}

console.log(`mode: ${MODE}, sponsor: ${SPONSOR}, ${SP.shared ? "one shared code, redemptions" : "codes"}: ${COUNT}`);
await ensureCoupon(SP.coupon, 4000, SP.name);
await ensureCoupon("GFVA_CREDIT_39", 3900, "Assessment credit");

const rows = ["code,max_redemptions,created"];
const n = SP.shared ? 1 : COUNT;
for (let i = 0; i < n; i++) {
  const code = SP.shared ? SP.prefix : SP.prefix + "-" + crypto.randomBytes(4).toString("hex").toUpperCase();
  const max = SP.shared ? String(COUNT) : "1";
  const pc = await stripe("promotion_codes", { coupon: SP.coupon, code, max_redemptions: max }, "POST");
  if (pc.status >= 400) { console.log(`FAIL | code ${i + 1}: ${JSON.stringify(pc.json).slice(0, 300)}`); process.exit(1); }
  rows.push(`${pc.json.code},${pc.json.max_redemptions},${new Date(pc.json.created * 1000).toISOString()}`);
}
const out = path.join(HERE, `${SPONSOR}_codes_${MODE}_${new Date().toISOString().slice(0, 10)}.csv`);
fs.writeFileSync(out, rows.join("\n") + "\n");
console.log(`PASS | ${n} code(s) written to ${out}`);
console.log("Do not commit the live CSV: the codes are spendable.");
