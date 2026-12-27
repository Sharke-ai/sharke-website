// Offline tests of both stores. No keys, email, or network needed.
// node --test tests/gfva_intake.test.mjs
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import submit from "../netlify/functions/submit-intake.mjs";

const endpoint = "https://xstb-yctn-kvma.n7d.xano.io/api:fixture/gfva/intake";
const config = {
  GFVA_INTAKE_STORE: "xano",
  GFVA_XANO_INTAKE_URL: endpoint,
  GFVA_XANO_INTAKE_TOKEN: "test-only",
};
const original = { ...process.env };
const originalFetch = globalThis.fetch;
const sample = {
  plan: "gfvc", stripe_session_id: "cs_test_example",
  email: "review@example.invalid", org_name: "Library", first_name: "QA", last_name: "Test",
  org_state: "OH", org_website: "", program_summary: "Adult literacy",
  ein: "123456789", grant_revenue_share: "25%", funding_concern: "Next year",
};
const post = (fields = {}, method = "POST") => submit(new Request("https://example.invalid", {
  method, ...(method === "POST" && { body: JSON.stringify({ ...sample, ...fields }) }),
}));
const ok = { recorded: true, stripe_session_id: sample.stripe_session_id, duplicate: false };
let requests, upstream;
beforeEach(() => {
  Object.assign(process.env, config);
  requests = [];
  upstream = () => Response.json(ok);
  globalThis.fetch = async (url, opts) => {
    requests.push({ url: String(url), ...opts });
    return upstream();
  };
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const key of Object.keys(config)) {
    if (key in original) process.env[key] = original[key];
    else delete process.env[key];
  }
});

test("private intake sends questionnaire only and confirms the same receipt", async () => {
  const res = await post({
    email: " " + sample.email + " ", amount_total: 3900, paid: true,
    stripe_channel: "techsoup", credit: 79, approved: true, submitted_at: "yesterday",
    destination: "https://example.invalid", status: "done",
  });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, duplicate: false });
  assert.equal(requests.length, 1);
  const req = requests[0];
  assert.equal(req.url, endpoint);
  assert.equal(req.method, "POST");
  assert.equal(req.headers.Authorization, "Bearer test-only");
  assert.equal(req.redirect, "error");
  assert(req.signal instanceof AbortSignal);
  assert.deepEqual(JSON.parse(req.body), sample);
});

test("a lost reply followed by an exact duplicate is safe, a conflict is not", async () => {
  upstream = () => { throw new DOMException("timed out", "TimeoutError"); };
  assert.equal((await post()).status, 502);
  upstream = () => Response.json({ ...ok, duplicate: true });
  assert.deepEqual(await (await post()).json(), { ok: true, duplicate: true });
  assert.equal(requests[0].body, requests[1].body);
  upstream = () => Response.json({ ...ok }, { status: 409 });
  assert.equal((await post({ email: "someoneelse@example.invalid" })).status, 502);
  assert.deepEqual(requests.map(r => r.url), [endpoint, endpoint, endpoint]);
});

test("no false success, upstream details or sheet fallback on a failed acknowledgment", async () => {
  const failures = [
    () => Response.json({ status: "success" }), () => Response.json({ recorded: true }),
    () => Response.json({ ...ok, recorded: false }), () => Response.json({ ...ok, duplicate: "false" }),
    () => Response.json({ ...ok, stripe_session_id: "cs_test_wrong" }),
    () => new Response("<html>sign in</html>"), () => Response.json(null),
    () => Response.json(ok, { status: 202 }), () => Response.json(ok, { status: 401 }),
    () => Response.json({ message: sample.email }, { status: 500 }),
    () => { throw Error("secret failure"); },
  ];
  for (const failure of failures) {
    upstream = failure;
    const res = await post();
    assert.equal(res.status, 502);
    const body = await res.json();
    assert.equal(body.ok, false);
    assert.doesNotMatch(JSON.stringify(body), /test-only|cs_test|example\.invalid|secret failure/);
  }
  assert.deepEqual(requests.map(r => r.url), failures.map(() => endpoint));
});

test("invalid configuration stops before any outbound request", async () => {
  for (const bad of [
    { GFVA_INTAKE_STORE: "xan" }, { GFVA_XANO_INTAKE_TOKEN: "" }, { GFVA_XANO_INTAKE_URL: "" },
    ...[endpoint + "?route=elsewhere", endpoint.replace("https:", "http:"),
      endpoint.replace("xano.io", "xano.io.example.invalid"), endpoint.replace("//", "//user@"),
      endpoint.replace("/gfva/intake", "/other")].map(GFVA_XANO_INTAKE_URL => ({ GFVA_XANO_INTAKE_URL })),
  ]) {
    Object.assign(process.env, config, bad);
    assert.equal((await post()).status, 503);
  }
  assert.equal(requests.length, 0);
});

test("rejects malformed IDs, invalid fields, oversize bodies and wrong methods", async () => {
  for (const fields of [{ stripe_session_id: "" }, { stripe_session_id: "not_a_session" },
      { stripe_session_id: ["SEAT_" + "a".repeat(24)] }, { email: " " }, { org_name: {} },
      { funding_concern: ["test"] }]) assert.equal((await post(fields)).status, 400);
  assert.equal((await post({ program_summary: "a".repeat(65536) })).status, 413);
  assert.equal((await post({}, "GET")).status, 405);
  assert.equal(requests.length, 0);
});

test("default, explicit rollback, seats and other products stay on their existing route", async () => {
  upstream = () => Response.json({ status: "success" });
  for (const fields of [{ plan: "dfy" }, { plan: "grb" }, { stripe_session_id: "SEAT_" + "a".repeat(24) }]) {
    assert.equal((await post(fields)).status, 200);
  }
  process.env.GFVA_INTAKE_STORE = "sheet";
  assert.equal((await post()).status, 200);
  for (const key of Object.keys(config)) delete process.env[key];
  assert.equal((await post()).status, 200);
  assert.equal(requests.length, 5);
  for (const req of requests) {
    assert.equal(new URL(req.url).host, "script.google.com");
    assert.equal(req.headers.Authorization, undefined);
  }
});

test("an optional EIN remains empty for manual resolution", async () => {
  assert.equal((await post({ ein: undefined })).status, 200);
  assert.equal(JSON.parse(requests[0].body).ein, "");
});

test("warm-up touches neither store", async () => {
  assert.deepEqual(await (await post({ warm: true })).json(), { ok: true });
  assert.equal(requests.length, 0);
});
