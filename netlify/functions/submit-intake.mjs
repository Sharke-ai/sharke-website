// The browser receives success only when the selected store confirms the intake.
// The 48-hour clock starts at submit. Keep existing traffic on the sheet until
// the Xano order and review flow is explicitly enabled on the server.
const GOOGLE_SHEET_URL =
  "https://script.google.com/macros/s/AKfycbxcV9lFHnJ-41TOTZRn2hJYSb2vj_vbXMvVUFA9z_Ao_ILu_Tt7e-lAUM1a3qXYKDrZVg/exec";

// This endpoint also serves non-Assessment orders. Migrate only Stripe GFVA
// questionnaires. Sponsored seats have a separate proof of purchase.
const SEAT = /^SEAT_[A-Za-z0-9]{20,40}$/;
const XANO_ORIGIN = "https://xstb-yctn-kvma.n7d.xano.io";
const INTAKE_FIELDS = [
  "email", "first_name", "last_name", "org_name", "org_state", "org_website",
  "program_summary", "ein", "grant_revenue_share", "funding_concern",
];

function intakeError(status) {
  return Response.json({ ok: false, error: "Could not record the Assessment. Please try again." }, { status });
}

async function recordAssessment(payload) {
  const { GFVA_INTAKE_STORE, GFVA_XANO_INTAKE_URL, GFVA_XANO_INTAKE_TOKEN } = process.env;
  const session = payload.stripe_session_id;
  if (typeof session !== "string" || !/^cs_(test|live)_[A-Za-z0-9]+$/.test(session) || session.length > 255) {
    return intakeError(400);
  }

  // Never forward browser claims about payment, approval, affiliation or credit.
  // Xano verifies Stripe independently and timestamps the intake on receipt.
  const intake = { plan: "gfvc", stripe_session_id: session };
  for (const key of INTAKE_FIELDS) {
    const value = payload[key] ?? "";
    if (typeof value !== "string") return intakeError(400);
    intake[key] = value.trim();
  }
  if (!intake.email || !intake.org_name) return intakeError(400);
  const body = JSON.stringify(intake);
  if (Buffer.byteLength(body) > 65536) return intakeError(413);

  // Never silently switch stores on a timeout or partial configuration. The
  // write could already have succeeded. Retrying with the same session is safe.
  if (GFVA_INTAKE_STORE !== "xano" || !GFVA_XANO_INTAKE_TOKEN?.trim() ||
      !URL.canParse(GFVA_XANO_INTAKE_URL)) return intakeError(503);
  try {
    const url = new URL(GFVA_XANO_INTAKE_URL);
    if (url.origin !== XANO_ORIGIN || url.username || url.password || url.search || url.hash ||
        !/^\/api:[A-Za-z0-9_-]+\/gfva\/intake$/.test(url.pathname)) return intakeError(503);

    const res = await fetch(url, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(8000),
      headers: {
        "Authorization": "Bearer " + GFVA_XANO_INTAKE_TOKEN,
        "Content-Type": "application/json",
      },
      body,
    });
    if (res.status !== 200 && res.status !== 201) return intakeError(502);
    const saved = await res.json();
    if (saved?.recorded !== true || saved.stripe_session_id !== session ||
        typeof saved.duplicate !== "boolean") return intakeError(502);
    return Response.json({ ok: true, duplicate: saved.duplicate });
  } catch {
    // Do not expose the questionnaire, session ID, response body or auth details.
    return intakeError(502);
  }
}

export default async (req) => {
  if (req.method !== "POST") {
    return new Response(JSON.stringify({ ok: false, error: "Method not allowed" }), {
      status: 405,
      headers: { "Content-Type": "application/json" },
    });
  }

  let payload;
  try {
    payload = await req.json();
  } catch {
    return new Response(JSON.stringify({ ok: false, error: "Invalid request body" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  if (payload && payload.warm === true) {
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }

  // Minimal sanity gate so junk POSTs don't append blank rows.
  if (!payload || !payload.email || !payload.org_name) {
    return new Response(JSON.stringify({ ok: false, error: "Missing required fields" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  const seat = typeof payload.stripe_session_id === "string" && SEAT.test(payload.stripe_session_id);
  if (payload.plan === "gfvc" && !seat &&
      (process.env.GFVA_INTAKE_STORE ?? "sheet") !== "sheet") {
    return recordAssessment(payload);
  }

  // 8s, not 20s: a Netlify function is killed at 10s, so a 20s abort never
  // fires and the platform's generic failure replaces our own error path.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    // Apps Script answers with a 302 to script.googleusercontent.com; fetch
    // follows it.
    // ⛔ A 2xx proves ONLY that Google replied. ContentService ALWAYS returns
    // HTTP 200, including from doPost's own catch branch, so a failed
    // appendRow arrives here as a 200 carrying {"status":"error"}. A stale
    // deployment URL likewise serves an HTML sign-in page with a 200. The row
    // append is confirmed by the BODY and by nothing else. The buyer has
    // already paid at this point (the payload carries stripe_session_id), so
    // a false ok:true takes money and records no order.
    const res = await fetch(GOOGLE_SHEET_URL, {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: JSON.stringify(payload),
      redirect: "follow",
      signal: controller.signal,
    });
    clearTimeout(timer);

    if (!res.ok) {
      console.error("[submit-intake] non-2xx from intake store", res.status);
      return new Response(
        JSON.stringify({ ok: false, error: "Intake store rejected the submission (" + res.status + ")" }),
        { status: 502, headers: { "Content-Type": "application/json" } }
      );
    }

    const raw = await res.text();
    let verdict;
    try {
      verdict = JSON.parse(raw);
    } catch {
      // Not JSON. Almost always Google serving an HTML sign-in or error page
      // with a 200, which means the deployment URL is stale or its access
      // changed. No row was written.
      console.error("[submit-intake] unreadable body from intake store", raw.slice(0, 300));
      return new Response(
        JSON.stringify({ ok: false, error: "Intake store returned an unreadable response" }),
        { status: 502, headers: { "Content-Type": "application/json" } }
      );
    }

    if (!verdict || verdict.status !== "success") {
      // Real reason to the log, generic message to the buyer. Never render an
      // upstream exception into anything a customer reads.
      console.error(
        "[submit-intake] intake store did not record the row",
        JSON.stringify({ verdict, session: payload.stripe_session_id || null, email: payload.email })
      );
      return new Response(
        JSON.stringify({ ok: false, error: "Intake store did not record the submission" }),
        { status: 502, headers: { "Content-Type": "application/json" } }
      );
    }

    // duplicate:true means this stripe_session_id was already recorded. The
    // order exists, so this is a success for the buyer, not a second row.
    const duplicate = verdict.duplicate === true;
    if (duplicate) {
      console.warn("[submit-intake] duplicate submission for", payload.stripe_session_id || "(no session)");
    }

    // `duplicate` is echoed so the de-duplication can be verified from outside
    // without opening the sheet. Callers key on ok === true and ignore it.
    return new Response(JSON.stringify({ ok: true, duplicate }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  } catch (err) {
    clearTimeout(timer);
    const reason = err && err.name === "AbortError" ? "timeout" : "network error";
    return new Response(JSON.stringify({ ok: false, error: "Could not reach the intake store (" + reason + ")" }), {
      status: 502,
      headers: { "Content-Type": "application/json" },
    });
  }
};
