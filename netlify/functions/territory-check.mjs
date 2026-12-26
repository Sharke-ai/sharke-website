// HO-032. Both checkout steps use the same public IRS lookup. Never expose
// customer status, advisor relationships, names or the buyer's EIN in logs.
const TERRITORY_URL = "https://xstb-yctn-kvma.n7d.xano.io/api:TCdxZ6gE/territory/check?ein=";

export async function territoryCheck(body) {
  const entered = typeof body?.ein === "string" ? body.ein.trim() : "";
  if (!/^\d{2}-?\d{7}$/.test(entered)) {
    return body?.no_ein === true && !entered
      ? { route: "card", band: "unknown", ein: "" }
      : { error: "EIN_REQUIRED" };
  }

  const ein = entered.replace("-", "");
  try {
    const response = await fetch(TERRITORY_URL + ein, { signal: AbortSignal.timeout(6000) });
    if (response.ok) {
      const result = await response.json();
      if (result?.route === "call_request") return { route: "call_request", band: result.band, ein };
      if (result?.route === "card") return { route: "card", band: result.band, ein };
    }
  } catch {
    // Per the checkout rule, a failed public lookup allows the sale.
  }
  console.warn("Territory lookup unavailable. Continuing checkout.");
  return { route: "card", band: "unknown", ein };
}

export default async (req) => {
  if (req.method !== "POST") return Response.json({ error: "Method not allowed" }, { status: 405 });
  let body;
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: "Invalid request body" }, { status: 400 });
  }
  return Response.json(await territoryCheck(body), { headers: { "Cache-Control": "no-store" } });
};
