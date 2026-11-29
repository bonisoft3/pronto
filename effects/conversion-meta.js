// Reports one conversion to Meta's Conversions API. The sink's credential
// carries the access token, so the handler holds none. The airlock's host
// settles a conversion without consent before this runs, and `email` is
// already Meta's normalized SHA-256, in hex.
// Asked again rather than refused: a timeout, a rate limit. An expired or
// revoked token is Meta's 400 with code 190, refused: no retry renews it.
const RETRIED = [408, 429];
// Graph API error codes Meta documents as temporary, which it may answer with
// a 4xx: unknown, service, and the app, user and account rate limits.
const TRANSIENT = [1, 2, 4, 17, 341, 613];
const transient = (body) => body?.error?.is_transient === true || TRANSIENT.includes(body?.error?.code);

export async function issue(input, sink) {
  // Meta refuses an event with no customer-information match key, and failed
  // is a refusal.
  if (!input.fbclick && !input.email) return { done: { skipped: "no match key" } };
  // A website event needs the browser's user agent and the page's address:
  // the ad click's landing, else the page the consent was recorded on.
  const url = input.landing ?? input.page;
  if (!input.user_agent || !url) return { done: { skipped: "no website context" } };
  const user_data = { client_user_agent: input.user_agent };
  if (input.fbclick) user_data.fbc = `fb.1.${input.fbclick.clicked_ms}.${input.fbclick.click_id}`;
  if (input.email) user_data.em = [input.email];
  const event = {
    event_name: input.event,
    event_time: input.time,
    event_id: input.id,
    action_source: "website",
    event_source_url: url,
    user_data,
    custom_data: { value: input.minor ? input.amount / 100 : input.amount, currency: input.currency },
  };
  const r = await sink.fetch(`/v27.0/${input.pixel}/events`, { method: "POST", body: { data: [event] } });
  // A 2xx that did not receive the one event, as a proxy's page, is no report.
  if (r.status >= 200 && r.status < 300) {
    if (r.body?.events_received !== 1) throw new Error(`Conversions API answered ${r.status} without receiving the event`);
    return { done: { events_received: r.body.events_received, fbtrace_id: r.body.fbtrace_id } };
  }
  if (r.status >= 400 && r.status < 500 && !RETRIED.includes(r.status) && !transient(r.body)) return { failed: { status: r.status, body: r.body } };
  throw new Error(`Conversions API answered ${r.status}`);
}
