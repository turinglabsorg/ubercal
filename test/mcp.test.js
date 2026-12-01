import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { describe, test } from "node:test";
import { api, connectCalendars, fakeGoogle, foreignSession, request, signIn, startApp } from "./helpers.js";

const ADA = { sub: "100000000000000000001", email: "ada@example.com", name: "Ada" };
const BOB = { sub: "100000000000000000002", email: "bob@example.com", name: "Bob" };
const READ_WRITE = "openid email https://www.googleapis.com/auth/calendar.readonly https://www.googleapis.com/auth/calendar.events.owned";
const APP = "https://space.cora.test/connectors/oauth/ubercal/callback";
const pkce = () => { const verifier = randomBytes(32).toString("base64url"); return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") }; };

/** Ada with her Google calendar merged (a weekly standup, a free gym slot) and an .ics-free setup. */
async function ada(t, { write = true } = {}) {
  const google = await fakeGoogle();
  t.after(google.close);
  const running = await startApp(t, { google });
  google.state.calendars[ADA.sub] = [
    { id: "ada@example.com", summary: "Ada", primary: true, timeZone: "Europe/Rome", accessRole: "owner" },
    { id: "team@group.calendar.google.com", summary: "Team", timeZone: "Europe/Rome", accessRole: "reader" },
  ];
  google.put("ada@example.com", { id: "standup", iCalUID: "standup@google.com", status: "confirmed", summary: "Standup", description: "Daily notes in the doc", location: "Room 2", start: { dateTime: "2026-11-02T09:30:00+01:00", timeZone: "Europe/Rome" }, end: { dateTime: "2026-11-02T10:00:00+01:00", timeZone: "Europe/Rome" }, recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=MO"] });
  google.put("ada@example.com", { id: "gym", iCalUID: "gym@google.com", status: "confirmed", transparency: "transparent", summary: "Maybe gym", start: { dateTime: "2026-11-02T13:00:00+01:00" }, end: { dateTime: "2026-11-02T14:00:00+01:00" } });
  const cookie = await signIn(running, google, ADA);
  await connectCalendars(running, google, cookie, ADA, write ? READ_WRITE : undefined, write);
  const me = (await api(running, cookie, "GET", "/me")).data;
  const source = (await api(running, cookie, "POST", "/sources", { kind: "google", connectionId: me.connections[0].id, calendarId: "ada@example.com" })).data.source;
  await api(running, cookie, "POST", "/pages", { timeZone: "Europe/Rome" });
  return { google, running, cookie, me, source };
}

const register = async (running, body = { client_name: "Cora", redirect_uris: [APP], token_endpoint_auth_method: "none" }) => {
  const response = await request(running.base, "/oauth/register", { method: "POST", body });
  return { status: response.status, data: await response.json() };
};

/** The whole authorization as Cora runs it: registration, consent while signed in, code for tokens. */
async function connect(running, cookie, { decision = "allow" } = {}) {
  const client = (await register(running)).data;
  const { verifier, challenge } = pkce();
  const query = new URLSearchParams({ response_type: "code", client_id: client.client_id, redirect_uri: APP, state: "nonce-1", code_challenge: challenge, code_challenge_method: "S256", scope: "calendar", resource: `${running.origin}/mcp` });
  const consent = await request(running.base, `/oauth/authorize?${query}`, { cookie });
  assert.equal(consent.status, 200);
  const html = await consent.text();
  const signed = /name="request" value="([^"]+)"/.exec(html)[1].replace(/&quot;/g, "\"").replace(/&amp;/g, "&");
  const answer = await fetch(`${running.base}/oauth/authorize`, { method: "POST", redirect: "manual", headers: { Cookie: cookie, Origin: running.origin, "Content-Type": "application/x-www-form-urlencoded" }, body: "decision=allow" });
  assert.equal(answer.status, 400, "a POST without the signed request is refused");
  const back = await fetch(`${running.base}/oauth/authorize`, { method: "POST", redirect: "manual", headers: { Cookie: cookie, Origin: running.origin, "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ request: signed, decision }) });
  assert.equal(back.status, 302);
  const landing = new URL(back.headers.get("location"));
  return { client, verifier, landing, consent: { html, csp: consent.headers.get("content-security-policy") } };
}

const tokenCall = async (running, fields) => {
  const response = await fetch(`${running.base}/oauth/token`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields) });
  return { status: response.status, data: await response.json() };
};

let rpcId = 0;
const rpc = async (running, access, method, params = {}) => {
  const response = await fetch(`${running.base}/mcp`, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...(access ? { Authorization: `Bearer ${access}` } : {}) }, body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }) });
  return { status: response.status, headers: response.headers, data: response.status === 200 ? await response.json() : await response.json().catch(() => null) };
};
const call = async (running, access, name, args = {}) => {
  const { data } = await rpc(running, access, "tools/call", { name, arguments: args });
  return data.result.isError ? { error: data.result.content[0].text } : JSON.parse(data.result.content[0].text);
};

async function connected(t, options) {
  const setup = await ada(t, options);
  const { client, verifier, landing } = await connect(setup.running, setup.cookie);
  const tokens = (await tokenCall(setup.running, { grant_type: "authorization_code", code: landing.searchParams.get("code"), redirect_uri: APP, client_id: client.client_id, code_verifier: verifier })).data;
  return { ...setup, client, tokens };
}

describe("OAuth for apps", () => {
  test("metadata, registration of public clients only, and a refused redirect address", async (t) => {
    const google = await fakeGoogle();
    t.after(google.close);
    const running = await startApp(t, { google });
    const server = await (await request(running.base, "/.well-known/oauth-authorization-server")).json();
    assert.equal(server.issuer, running.origin);
    assert.deepEqual(server.code_challenge_methods_supported, ["S256"]);
    assert.equal(server.registration_endpoint, `${running.origin}/oauth/register`);
    const resource = await request(running.base, "/.well-known/oauth-protected-resource/mcp");
    assert.equal(resource.headers.get("access-control-allow-origin"), "*");
    assert.deepEqual((await resource.json()).authorization_servers, [running.origin]);
    const made = await register(running);
    assert.equal(made.status, 201);
    assert.match(made.data.client_id, /^uc_/);
    assert.equal(made.data.token_endpoint_auth_method, "none");
    assert.equal((await register(running, { redirect_uris: ["http://evil.example/cb"] })).status, 400, "plain http only on loopback");
    assert.equal((await register(running, { redirect_uris: ["http://127.0.0.1:8976/cb"] })).status, 201);
    assert.equal((await register(running, { redirect_uris: [APP], token_endpoint_auth_method: "client_secret_basic" })).status, 400);
    const unknown = await request(running.base, `/oauth/authorize?client_id=nobody&redirect_uri=${encodeURIComponent(APP)}`);
    assert.equal(unknown.status, 400, "an unknown app gets ubercal's page, never a redirect");
    const elsewhere = await request(running.base, `/oauth/authorize?${new URLSearchParams({ client_id: made.data.client_id, redirect_uri: "https://evil.example/cb", response_type: "code" })}`);
    assert.equal(elsewhere.status, 400);
    const noPkce = await request(running.base, `/oauth/authorize?${new URLSearchParams({ client_id: made.data.client_id, redirect_uri: APP, response_type: "code", state: "s" })}`);
    assert.equal(noPkce.status, 302);
    assert.equal(new URL(noPkce.headers.get("location")).searchParams.get("error"), "invalid_request");
  });

  test("signed out the person signs in first; then consents, and the app trades the code once with its verifier", async (t) => {
    const { running, cookie } = await ada(t);
    const client = (await register(running)).data;
    const { challenge } = pkce();
    const query = new URLSearchParams({ response_type: "code", client_id: client.client_id, redirect_uri: APP, state: "s1", code_challenge: challenge, code_challenge_method: "S256" });
    const signedOut = await request(running.base, `/oauth/authorize?${query}`);
    assert.equal(signedOut.status, 302);
    assert.equal(signedOut.headers.get("location"), `/auth/google?next=${encodeURIComponent(`/oauth/authorize?${query}`)}`);
    const { client: app, verifier, landing, consent } = await connect(running, cookie);
    assert.match(consent.html, /Cora/);
    assert.match(consent.html, /ada@example\.com/);
    assert.match(consent.csp, /form-action 'self' https:\/\/space\.cora\.test/);
    assert.ok(!/<script>/.test(consent.html), "no inline script");
    assert.equal(landing.origin + landing.pathname, APP);
    assert.equal(landing.searchParams.get("state"), "nonce-1");
    assert.equal(landing.searchParams.get("iss"), running.origin);
    const code = landing.searchParams.get("code");
    assert.equal((await tokenCall(running, { grant_type: "authorization_code", code, redirect_uri: APP, client_id: app.client_id, code_verifier: pkce().verifier })).status, 400, "a wrong verifier is refused");
    const fresh = await connect(running, cookie);
    const tokens = await tokenCall(running, { grant_type: "authorization_code", code: fresh.landing.searchParams.get("code"), redirect_uri: APP, client_id: fresh.client.client_id, code_verifier: fresh.verifier });
    assert.equal(tokens.status, 200);
    assert.equal(tokens.data.token_type, "Bearer");
    assert.equal(tokens.data.expires_in, 3600);
    assert.ok(tokens.data.refresh_token);
    assert.equal((await tokenCall(running, { grant_type: "authorization_code", code: fresh.landing.searchParams.get("code"), redirect_uri: APP, client_id: fresh.client.client_id, code_verifier: fresh.verifier })).status, 400, "a code works once");
    assert.ok(verifier);
  });

  test("Cancel sends the app access_denied and no code", async (t) => {
    const { running, cookie } = await ada(t);
    const { landing } = await connect(running, cookie, { decision: "deny" });
    assert.equal(landing.searchParams.get("error"), "access_denied");
    assert.equal(landing.searchParams.get("code"), null);
  });

  test("refresh tokens rotate, a reused one ends the grant, and revocation ends it too", async (t) => {
    const { running, client, tokens } = await connected(t);
    const renewed = await tokenCall(running, { grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: client.client_id });
    assert.equal(renewed.status, 200);
    assert.notEqual(renewed.data.refresh_token, tokens.refresh_token);
    assert.equal((await rpc(running, tokens.access_token, "ping")).status, 401, "the old access token ends with the renewal");
    assert.equal((await rpc(running, renewed.data.access_token, "ping")).status, 200);
    assert.equal((await tokenCall(running, { grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: client.client_id })).status, 400);
    assert.equal((await rpc(running, renewed.data.access_token, "ping")).status, 401, "reusing a refresh token ends the whole grant");
    const again = await connected(t);
    await fetch(`${again.running.base}/oauth/revoke`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token: again.tokens.refresh_token, client_id: again.client.client_id }) });
    assert.equal((await rpc(again.running, again.tokens.access_token, "ping")).status, 401);
    assert.equal((await tokenCall(again.running, { grant_type: "refresh_token", refresh_token: again.tokens.refresh_token })).status, 400);
  });
});

describe("the MCP server", () => {
  test("bookings made on the person's pages, with guest, notes, Meet link and answer", async (t) => {
    const { running, cookie, tokens } = await connected(t);
    const page = (await api(running, cookie, "GET", "/me")).data.pages[0];
    const token = new URL(page.url).pathname.split("/").pop();
    const booked = await request(running.base, `/book/${token}/reserve`, { method: "POST", origin: running.origin, body: { duration: 30, start: "2026-11-02T09:00:00.000Z", name: "Bob Rossi", email: "bob@example.com", notes: "About the launch" } });
    assert.equal(booked.status, 201);
    const found = await call(running, tokens.access_token, "list_bookings", { from: "2026-11-01", to: "2026-11-30", time_zone: "Europe/Rome" });
    assert.equal(found.time_zone, "Europe/Rome");
    assert.equal(found.bookings.length, 1);
    const [entry] = found.bookings;
    assert.equal(entry.guest, "Bob Rossi");
    assert.equal(entry.email, "bob@example.com");
    assert.equal(entry.page, page.name);
    assert.equal(entry.status, "confirmed");
    assert.equal(entry.answer, "needsAction");
    assert.equal(entry.notes, "About the launch");
    assert.match(entry.meet, /^https:\/\/meet\.google\.com\//);
    assert.match(entry.start, /^2026-11-02T10:00/);
    assert.deepEqual((await call(running, tokens.access_token, "list_bookings", { from: "2026-12-01", to: "2026-12-31" })).bookings, []);
  });

  test("without a token it answers 401 with where to authorise", async (t) => {
    const google = await fakeGoogle();
    t.after(google.close);
    const running = await startApp(t, { google });
    const bare = await rpc(running, "", "initialize", { protocolVersion: "2025-06-18" });
    assert.equal(bare.status, 401);
    assert.equal(bare.headers.get("www-authenticate"), `Bearer resource_metadata="${running.origin}/.well-known/oauth-protected-resource/mcp", scope="calendar"`);
    assert.match((await rpc(running, "x".repeat(43), "ping")).headers.get("www-authenticate"), /error="invalid_token"/);
    assert.equal((await fetch(`${running.base}/mcp`)).status, 405);
  });

  test("initialize, the tool list, and what is connected", async (t) => {
    const { running, tokens, source } = await connected(t);
    const init = await rpc(running, tokens.access_token, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "cora", version: "1" } });
    assert.equal(init.data.result.protocolVersion, "2025-06-18");
    assert.equal(init.data.result.serverInfo.name, "ubercal");
    assert.ok(init.data.result.capabilities.tools);
    const notified = await fetch(`${running.base}/mcp`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokens.access_token}` }, body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) });
    assert.equal(notified.status, 202);
    const list = (await rpc(running, tokens.access_token, "tools/list")).data.result.tools.map((tool) => tool.name);
    assert.deepEqual(list, ["get_overview", "list_events", "find_free_time", "list_bookings", "list_google_calendars", "create_event", "sync_now"]);
    const overview = await call(running, tokens.access_token, "get_overview");
    assert.equal(overview.account.email, ADA.email);
    assert.deepEqual(overview.google_accounts.map((item) => [item.email, item.can_add_events]), [[ADA.email, true]]);
    assert.equal(overview.calendars[0].id, source.id);
    assert.equal(overview.calendars[0].kind, "google");
    assert.equal(overview.share_links[0].name, "All my calendars");
    assert.match(overview.share_links[0].url, /\/feed\/[A-Za-z0-9_-]+\.ics$/);
    assert.equal(overview.booking_pages.length, 1);
    assert.equal((await rpc(running, tokens.access_token, "tools/call", { name: "nope" })).data.error.code, -32602);
  });

  test("events of the merged calendar, expanded, in the asked time zone, filtered by words and calendars", async (t) => {
    const { running, tokens, source } = await connected(t);
    const week = await call(running, tokens.access_token, "list_events", { from: "2026-11-02", to: "2026-11-17", time_zone: "Europe/Rome" });
    assert.equal(week.time_zone, "Europe/Rome");
    const standups = week.events.filter((event) => event.title === "Standup");
    assert.deepEqual(standups.map((event) => event.start), ["2026-11-02T09:30:00+01:00", "2026-11-09T09:30:00+01:00", "2026-11-16T09:30:00+01:00"]);
    assert.equal(standups[0].location, "Room 2");
    assert.equal(standups[0].description, "Daily notes in the doc");
    assert.equal(standups[0].calendar, "Ada (ada@example.com)");
    assert.equal(week.events.find((event) => event.title === "Maybe gym").free, true);
    assert.deepEqual((await call(running, tokens.access_token, "list_events", { from: "2026-11-02", to: "2026-11-17", text: "gym" })).events.map((event) => event.title), ["Maybe gym"]);
    assert.equal((await call(running, tokens.access_token, "list_events", { from: "2026-11-02", to: "2026-11-17", calendars: [source.id] })).count, 4);
    assert.match((await call(running, tokens.access_token, "list_events", { from: "2026-11-02", to: "2027-03-01" })).error, /62 days/);
    assert.match((await call(running, tokens.access_token, "list_events", { from: "next week", to: "2026-11-17" })).error, /date/);
    assert.match((await call(running, tokens.access_token, "list_events", { from: "2026-11-02", to: "2026-11-03", calendars: ["nowhere"] })).error, /get_overview/);
  });

  test("free time skips what is busy, keeps free events free, and stays inside the hours", async (t) => {
    const { running, tokens } = await connected(t);
    const free = await call(running, tokens.access_token, "find_free_time", { from: "2026-11-02", to: "2026-11-03", time_zone: "Europe/Rome", duration_minutes: 60, day_start: "09:00", day_end: "18:00" });
    assert.deepEqual(free.free.map((slot) => [slot.start, slot.end]), [["2026-11-02T10:00:00+01:00", "2026-11-02T18:00:00+01:00"]]);
    const weekend = await call(running, tokens.access_token, "find_free_time", { from: "2026-11-07", to: "2026-11-09", time_zone: "Europe/Rome" });
    assert.deepEqual(weekend.free, []);
  });

  test("an event goes into a calendar the account owns, with the invitation, and reaches the merged calendar", async (t) => {
    const { google, running, tokens } = await connected(t);
    const calendars = await call(running, tokens.access_token, "list_google_calendars", {});
    assert.deepEqual(calendars.calendars.map((item) => [item.id, item.access, Boolean(item.merged_as)]), [["ada@example.com", "owner", true], ["team@group.calendar.google.com", "reader", false]]);
    assert.match((await call(running, tokens.access_token, "create_event", { calendar: "team@group.calendar.google.com", title: "x", start: "2026-11-03T10:00", end: "2026-11-03T11:00" })).error, /not owned/);
    const made = await call(running, tokens.access_token, "create_event", { title: "Review with Bob", start: "2026-11-03T15:00", end: "2026-11-03T15:30", attendees: ["bob@example.com"], meet: true });
    assert.equal(made.created, true);
    assert.equal(made.start, "2026-11-03T15:00:00+01:00");
    assert.equal(made.meet, "https://meet.google.com/abc-defg-hij");
    const inserted = google.state.inserted.at(-1);
    assert.equal(inserted.calendarId, "ada@example.com");
    assert.equal(inserted.query.sendUpdates, "all");
    assert.equal(inserted.query.conferenceDataVersion, "1");
    assert.deepEqual(inserted.event.start, { dateTime: "2026-11-03T14:00:00.000Z", timeZone: "Europe/Rome" });
    assert.deepEqual(inserted.event.attendees, [{ email: "bob@example.com" }]);
    await call(running, tokens.access_token, "create_event", { title: "Offsite", start: "2026-11-05", end: "2026-11-07", notify: false });
    assert.deepEqual(google.state.inserted.at(-1).event.start, { date: "2026-11-05" });
    assert.equal(google.state.inserted.at(-1).query.sendUpdates, "none");
    assert.match((await call(running, tokens.access_token, "create_event", { title: "x", start: "2026-11-05", end: "2026-11-05T10:00" })).error, /both dates/);
  });

  test("an account that does not let ubercal add events is refused before Google", async (t) => {
    const { google, running, tokens } = await connected(t, { write: false });
    const before = google.state.inserted.length;
    assert.match((await call(running, tokens.access_token, "create_event", { title: "x", start: "2026-11-03T10:00", end: "2026-11-03T11:00" })).error, /let ubercal add events/);
    assert.equal(google.state.inserted.length, before);
    assert.equal((await call(running, tokens.access_token, "get_overview")).google_accounts[0].can_add_events, false);
  });

  test("sync_now reads the calendars again and skips one read a moment ago", async (t) => {
    const { google, running, tokens } = await connected(t);
    running.clock.now += 120000;
    google.put("ada@example.com", { id: "late", iCalUID: "late@google.com", status: "confirmed", summary: "Late add", start: { dateTime: "2026-11-04T09:00:00+01:00" }, end: { dateTime: "2026-11-04T10:00:00+01:00" } });
    const synced = await call(running, tokens.access_token, "sync_now");
    assert.equal(synced.read, 1);
    assert.equal(synced.calendars[0].status, "ok");
    assert.ok((await call(running, tokens.access_token, "list_events", { from: "2026-11-04", to: "2026-11-05", text: "late" })).count === 1);
    assert.equal((await call(running, tokens.access_token, "sync_now")).skipped, 1);
  });

  test("a token reaches only its own person's ubercal, and deleting the account ends it", async (t) => {
    const { running, tokens, cookie } = await connected(t);
    const bob = foreignSession(BOB);
    const bobView = await connect(running, bob);
    const bobTokens = (await tokenCall(running, { grant_type: "authorization_code", code: bobView.landing.searchParams.get("code"), redirect_uri: APP, client_id: bobView.client.client_id, code_verifier: bobView.verifier })).data;
    const seen = await call(running, bobTokens.access_token, "get_overview");
    assert.equal(seen.account.email, BOB.email);
    assert.deepEqual(seen.calendars, []);
    assert.equal((await call(running, bobTokens.access_token, "list_events", { from: "2026-11-02", to: "2026-11-17" })).count, 0);
    assert.equal((await api(running, cookie, "DELETE", "/account")).status, 200);
    assert.equal((await rpc(running, tokens.access_token, "ping")).status, 401);
  });
});
