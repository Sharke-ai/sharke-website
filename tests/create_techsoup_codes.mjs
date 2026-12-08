/**
 * D493 TechSoup member price: create the two coupons and a batch of single-use codes.
 *
 *   node tests/create_techsoup_codes.mjs test 5     (sandbox, safe, run this first)
 *   node tests/create_techsoup_codes.mjs live 25    (real Stripe config, Collin's yes, STATUS line 5)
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

if (!["test", "live"].includes(MODE) || !Number.isInteger(COUNT) || COUNT < 1 || COUNT > 200) {
  console.error("usage: node tests/create_techsoup_codes.mjs <test|live> <count 1..200>");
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
    console.error("  Coupons > New: id TECHSOUP_MEMBER_39, amount off $40.00 USD, duration Once");
    console.error("  Coupons > New: id GFVA_CREDIT_39, amount off $39.00 USD, duration Once");
    console.error("  TECHSOUP_MEMBER_39 > Promotion codes > New: limit to 1 redemption, one per member");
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

console.log(`mode: ${MODE}, codes: ${COUNT}`);
await ensureCoupon("TECHSOUP_MEMBER_39", 4000, "TechSoup member price");
await ensureCoupon("GFVA_CREDIT_39", 3900, "Assessment credit (TechSoup)");

const rows = ["code,created"];
for (let i = 0; i < COUNT; i++) {
  const code = "TS39-" + crypto.randomBytes(4).toString("hex").toUpperCase();
  const pc = await stripe("promotion_codes", { coupon: "TECHSOUP_MEMBER_39", code, max_redemptions: "1" }, "POST");
  if (pc.status >= 400) { console.log(`FAIL | code ${i + 1}: ${JSON.stringify(pc.json).slice(0, 300)}`); process.exit(1); }
  rows.push(`${pc.json.code},${new Date(pc.json.created * 1000).toISOString()}`);
}
const out = path.join(HERE, `techsoup_codes_${MODE}_${new Date().toISOString().slice(0, 10)}.csv`);
fs.writeFileSync(out, rows.join("\n") + "\n");
console.log(`PASS | ${COUNT} single-use codes written to ${out}`);
console.log("Do not commit the live CSV: the codes are spendable.");
