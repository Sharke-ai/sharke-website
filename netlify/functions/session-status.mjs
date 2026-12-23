// Post-payment session check for the intake pages. The intake page calls this with
// the session_id Stripe put in the return URL; we confirm the payment landed and
// hand back just enough to greet the buyer and prefill the form. Read-only against
// Stripe; returns the minimal field set (never amounts, ids, or card data) and only
// for the intake products (gfvc/grb one-time, dfy grant-office subscription), so it
// cannot be used to probe other checkout sessions. dfy responses also carry the
// buyer's selected tier from session metadata, for the /office-intake prefill.
export default async (req) => {
  if (req.method !== "POST") {
    return new Response(JSON.stringify({ error: "Method not allowed" }), {
      status: 405,
      headers: { "Content-Type": "application/json" },
    });
  }

  const STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY;
  if (!STRIPE_SECRET_KEY) {
    return new Response(JSON.stringify({ paid: false }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }

  let body;
  try {
    body = await req.json();
  } catch {
    return new Response(JSON.stringify({ paid: false }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }

  const sessionId = body && typeof body.session_id === "string" ? body.session_id : "";
  // HO-032 sponsored seats: a member who took a sponsor's seat has no Stripe session. Its
  // session id is SEAT_ plus 24 characters, checked against Xano instead of Stripe, and
  // answered in the same minimal shape as a paid Assessment. Fails closed like the rest.
  if (/^SEAT_[A-Za-z0-9]{20,40}$/.test(sessionId)) {
    try {
      const r = await fetch(
        "https://xstb-yctn-kvma.n7d.xano.io/api:TCdxZ6gE/seats/intake_check?session_id=" + encodeURIComponent(sessionId)
      );
      const j = await r.json();
      const out = j && j.paid === true
        ? { paid: true, email: String(j.email || ""), name: String(j.name || "") }
        : { paid: false };
      return new Response(JSON.stringify(out), { status: 200, headers: { "Content-Type": "application/json" } });
    } catch (err) {
      console.error("session-status seat error:", err);
      return new Response(JSON.stringify({ paid: false }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
  }
  // Checkout session ids: cs_live_... / cs_test_... Reject anything else outright.
  if (!/^cs_(live|test)_[A-Za-z0-9]+$/.test(sessionId)) {
    return new Response(JSON.stringify({ paid: false }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }

  try {
    const resp = await fetch(
      `https://api.stripe.com/v1/checkout/sessions/${sessionId}`,
      { headers: { Authorization: `Bearer ${STRIPE_SECRET_KEY}` } }
    );
    const session = await resp.json();

    const plan = session && session.metadata ? session.metadata.plan : null;
    // dfy is a subscription, but a completed no-trial subscription session is
    // also payment_status "paid", and a future trial would fail closed here,
    // which is the safe direction. One predicate covers all three plans.
    const isIntakeProduct = plan === "gfvc" || plan === "grb" || plan === "dfy";
    const paid = isIntakeProduct && session.payment_status === "paid";

    if (!paid) {
      return new Response(JSON.stringify({ paid: false }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }

    const details = session.customer_details || {};
    const out = {
      paid: true,
      email: details.email || session.customer_email || "",
      name: details.name || "",
    };
    if (plan === "dfy" && session.metadata && session.metadata.tier) {
      out.tier = session.metadata.tier;
    }
    return new Response(
      JSON.stringify(out),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  } catch (err) {
    console.error("session-status error:", err);
    // Fail open: the intake form must never be blocked by this check.
    return new Response(JSON.stringify({ paid: false }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }
};
