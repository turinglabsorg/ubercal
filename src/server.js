/**
 * The site: the landing, the app behind Google sign-in, its JSON API, and the
 * feeds themselves at their secret links. One process, no framework.
 */
import { createHash, randomBytes } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import http from "node:http";
import { extname, join, normalize, sep } from "node:path";
import { ObjectId } from "mongodb";
import { occurrences } from "./agenda.js";
import { AHEAD, BUFFERS, busyBetween, cleanHours, DEFAULT_HOURS, DURATIONS, freeSlots, notifyBooking, NOTICE, slugProblem } from "./booking.js";
import { buildFeed, REFRESH_MINUTES, renderFeed, SHOWS } from "./feeds.js";
import { CALENDAR_SCOPES, canWrite, GoogleError, SIGN_IN_SCOPES, WRITE_SCOPE } from "./google.js";
import { LANGUAGES } from "./mail.js";
import { isZone } from "./tz.js";
import { normalizeUrl } from "./net.js";
import { feedWindow } from "./window.js";
import { open, seal, signJson, token, verifyJson } from "./secrets.js";
import { accessToken, freshenFeed, rebuildFeeds, syncSource } from "./sync.js";
import { consentPage, problemPage } from "./consent.js";
import { createMcp } from "./mcp.js";
import { createOAuth, OAuthError } from "./oauth.js";

// The Fluxkit session: every Fluxkit tool on a fluxkit.dev subdomain reads the same signed cookie.
const SESSION = "fluxkit_session";
const OAUTH = "ubercal_oauth";
const SESSION_DAYS = 30;
export const LIMITS = { sources: 25, feeds: 10, pages: 10 };
const MIME = {
  ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".svg": "image/svg+xml",
  ".png": "image/png", ".ico": "image/x-icon", ".woff2": "font/woff2", ".json": "application/json", ".txt": "text/plain; charset=utf-8", ".webmanifest": "application/manifest+json",
};
const PAGE_HEADERS = {
  "Content-Security-Policy": "default-src 'self'; img-src 'self' data: https://*.googleusercontent.com; style-src 'self'; script-src 'self'; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
};

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function parseCookies(header = "") {
  const cookies = {};
  for (const part of String(header).split(";")) {
    const index = part.indexOf("=");
    if (index > 0) cookies[part.slice(0, index).trim()] = decodeURIComponent(part.slice(index + 1).trim());
  }
  return cookies;
}

function send(res, status, body, headers = {}) {
  const json = typeof body !== "string";
  res.writeHead(status, { "Content-Type": json ? "application/json; charset=utf-8" : "text/plain; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", ...headers });
  res.end(json ? JSON.stringify(body) : body);
}

function redirect(res, location, headers = {}) {
  res.writeHead(302, { Location: location, "Cache-Control": "no-store", ...headers });
  res.end();
}

async function readJson(req) {
  if (!/^application\/json\b/i.test(req.headers["content-type"] || "")) throw new HttpError(415, "Send JSON.");
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 64 * 1024) throw new HttpError(413, "Too large.");
    chunks.push(chunk);
  }
  try {
    const data = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error();
    return data;
  } catch {
    throw new HttpError(400, "Send a JSON object.");
  }
}

/** A small body as an object: an HTML form or JSON, as OAuth clients send either. */
async function readForm(req, limit = 16 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, "Too large.");
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (/^application\/json\b/i.test(req.headers["content-type"] || "")) {
    try {
      const data = JSON.parse(text || "{}");
      if (data && typeof data === "object" && !Array.isArray(data)) return data;
    } catch {}
    throw new HttpError(400, "Send a JSON object.");
  }
  return Object.fromEntries(new URLSearchParams(text));
}

// Apps acting for a person (OAuth and MCP) may call from a browser: these answers carry no cookie and allow any origin.
const OIDC_RELAYS = [
  {
    pattern: /^leadtrkr\.[A-Za-z0-9_-]{16,256}$/,
    title: "leadtrkr",
    target: "https://leadtrkr--notseb.usecora.space/api/auth/google/callback",
    formAction: "https://leadtrkr--notseb.usecora.space",
  },
  {
    pattern: /^awadmin\.[A-Za-z0-9_-]{16,256}$/,
    title: "Alien Watch Admin",
    target: "https://admin.alienwatch.buzz/auth/google/callback",
    formAction: "https://admin.alienwatch.buzz",
  },
  {
    pattern: /^buzzadmin\.[A-Za-z0-9_-]{16,256}$/,
    title: "Buzz Admin",
    target: "https://buzz-admin--notseb.usecora.space/api/auth/google/callback",
    formAction: "https://buzz-admin--notseb.usecora.space",
  },
];

function matchOidcRelay(state) {
  return OIDC_RELAYS.find((relay) => relay.pattern.test(state)) || null;
}

const OPEN = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "Authorization, Content-Type, Mcp-Protocol-Version, Mcp-Session-Id", "Access-Control-Allow-Methods": "GET, POST, OPTIONS", "Access-Control-Expose-Headers": "WWW-Authenticate, Mcp-Session-Id" };

function objectId(value) {
  try { return new ObjectId(String(value)); } catch { throw new HttpError(404, "Not found."); }
}

function cleanName(value, fallback) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim().slice(0, 80);
  return text || fallback;
}

export function createServer(context, config) {
  const { db, google, dataKey } = context;
  const sessionKey = config.sessionKey;
  const publicUrl = config.publicUrl.replace(/\/$/, "");
  const origin = new URL(publicUrl).origin;
  const secure = publicUrl.startsWith("https:");
  const redirectUri = `${publicUrl}/auth/google/callback`;
  const webDir = config.webDir;
  const recent = new Map();
  const oauth = createOAuth(context, { publicUrl });
  const mcp = createMcp(context, { publicUrl });

  const host = new URL(publicUrl).hostname;
  const sharedDomain = config.cookieDomain && (host === config.cookieDomain || host.endsWith(`.${config.cookieDomain}`)) ? config.cookieDomain : "";
  const cookie = (name, value, { maxAge, path = "/", shared = false } = {}) =>
    `${name}=${encodeURIComponent(value)}; Path=${path}${shared && sharedDomain ? `; Domain=${sharedDomain}` : ""}; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}${maxAge !== undefined ? `; Max-Age=${maxAge}` : ""}`;
  const sessionCookie = (value, maxAge) => cookie(SESSION, value, { maxAge, shared: true });

  /** The person behind the Fluxkit session; someone who signed in on another Fluxkit tool gets an ubercal account here. */
  async function currentUser(req) {
    const session = verifyJson(sessionKey, parseCookies(req.headers.cookie)[SESSION], context.now());
    if (!session?.sub || !session.email) return null;
    const known = await db.users.findOne({ googleSub: String(session.sub) });
    if (known) return known;
    return enroll({ sub: session.sub, email: session.email, name: session.name, picture: session.picture });
  }

  async function enroll(claims) {
    const now = new Date(context.now());
    const user = await db.users.findOneAndUpdate(
      { googleSub: String(claims.sub) },
      { $set: { email: claims.email, name: String(claims.name || "").slice(0, 120), picture: /^https:\/\/[a-z0-9.-]+\.googleusercontent\.com\//.test(claims.picture || "") ? claims.picture : "", lastLoginAt: now }, $setOnInsert: { createdAt: now } },
      { upsert: true, returnDocument: "after" },
    );
    if (!(await db.feeds.countDocuments({ userId: user._id }))) await createFeed(user, { name: "All my calendars", others: "full" });
    return user;
  }

  function throttle(key, limit, windowMs) {
    const now = context.now();
    const hits = (recent.get(key) || []).filter((at) => at > now - windowMs);
    if (hits.length >= limit) throw new HttpError(429, "Too many requests: wait a minute.");
    hits.push(now);
    recent.set(key, hits);
    if (recent.size > 5000) for (const [entry, times] of recent) if (!times.some((at) => at > now - windowMs)) recent.delete(entry);
  }

  function feedView(feed) {
    const url = `${publicUrl}/feed/${feed.token}.ics`;
    return {
      id: String(feed._id), name: feed.name, url, webcal: url.replace(/^https?:/, "webcal:"), calendars: feed.calendars || {}, others: feed.others || "full", language: LANGUAGES.includes(feed.language) ? feed.language : "en",
      ...(() => { const window = feedWindow(feed, context.now()); return { from: window.from === null ? null : new Date(window.from), until: window.until === null ? null : new Date(window.until) }; })(), count: feed.count || 0, builtAt: feed.builtAt || null, changedAt: feed.changedAt || null, fetchedAt: feed.fetchedAt || null, error: feed.error || "",
    };
  }

  function sourceView(source) {
    return {
      id: String(source._id), kind: source.kind, name: source.name, enabled: source.enabled !== false, status: source.status || "pending", error: source.error || "",
      syncedAt: source.syncedAt || null, changedAt: source.changedAt || null, eventCount: source.eventCount || 0, color: source.color || "",
      connectionId: source.connectionId ? String(source.connectionId) : null, calendarId: source.calendarId || null, host: source.host || null,
    };
  }

  async function state(user) {
    const [connections, sources, feeds, lease, pages] = await Promise.all([
      db.connections.find({ userId: user._id }).sort({ createdAt: 1 }).toArray(),
      db.sources.find({ userId: user._id }).sort({ createdAt: 1 }).toArray(),
      db.feeds.find({ userId: user._id }, { projection: { ics: 0 } }).sort({ createdAt: 1 }).toArray(),
      db.leases.findOne({ _id: "sync" }),
      db.pages.find({ userId: user._id }).sort({ createdAt: 1 }).toArray(),
    ]);
    const upcoming = await db.appointments.find({ userId: user._id, status: { $in: ["confirmed", "declined"] }, end: { $gt: new Date(context.now()) } }).sort({ start: 1 }).limit(50).toArray();
    const last = lease?.finishedAt || null;
    return {
      user: { email: user.email, name: user.name || "", picture: user.picture || "" },
      google: { configured: google.configured },
      connections: connections.map((connection) => ({ id: String(connection._id), email: connection.email, status: connection.status || "ok", canWrite: canWrite(connection.scope) })),
      sources: sources.map(sourceView),
      feeds: feeds.map(feedView),
      pages: pages.map((page) => pageView(page, connections, upcoming)),
      sync: { minutes: REFRESH_MINUTES, lastRunAt: last, nextRunAt: last ? new Date(last.getTime() + REFRESH_MINUTES * 60000) : null },
      limits: LIMITS,
    };
  }

  async function feedSettings(user, body, current = {}) {
    const settings = {};
    if (body.name !== undefined || !current.name) settings.name = cleanName(body.name, current.name || "My calendars");
    if (body.others !== undefined) {
      if (!SHOWS.includes(body.others)) throw new HttpError(400, "A calendar is shown in full, as busy time, or not at all.");
      settings.others = body.others;
    }
    if (body.language !== undefined) {
      if (!LANGUAGES.includes(body.language)) throw new HttpError(400, "A link speaks Italian, English, Spanish or French.");
      settings.language = body.language;
    }
    // The window: events from `from` until `until`, each an instant or null for no limit.
    for (const edge of ["from", "until"]) {
      if (body[edge] === undefined) continue;
      if (body[edge] === null || body[edge] === "") { settings[edge] = null; continue; }
      const at = Date.parse(body[edge]);
      if (!Number.isFinite(at)) throw new HttpError(400, "Choose the dates the link shows.");
      settings[edge] = new Date(at);
    }
    const window = feedWindow({ ...current, ...settings }, context.now());
    if (window.from !== null && window.until !== null && window.until <= window.from) throw new HttpError(400, "The end of the link's dates has to come after the start.");
    if (body.calendars !== undefined) {
      const entries = body.calendars && typeof body.calendars === "object" && !Array.isArray(body.calendars) ? Object.entries(body.calendars) : null;
      if (!entries || entries.length > LIMITS.sources || entries.some(([, show]) => !SHOWS.includes(show))) throw new HttpError(400, "A calendar is shown in full, as busy time, or not at all.");
      const ids = entries.map(([id]) => objectId(id));
      const owned = await db.sources.countDocuments({ _id: { $in: ids }, userId: user._id });
      if (owned !== ids.length) throw new HttpError(400, "Choose calendars from your list.");
      settings.calendars = Object.fromEntries(entries.map(([id, show]) => [String(objectId(id)), show]));
    }
    return settings;
  }

  function pageView(page, connections, upcoming = []) {
    const connection = page.target && connections.find((entry) => String(entry._id) === String(page.target.connectionId));
    return {
      id: String(page._id), name: page.name, description: page.description || "", slug: page.slug || "", url: page.slug ? `${publicUrl}/${page.slug}` : `${publicUrl}/book/${page.token}`, durations: page.durations, hours: page.hours,
      timeZone: page.timeZone, noticeMinutes: page.noticeMinutes, daysAhead: page.daysAhead, bufferMinutes: page.bufferMinutes, meet: page.meet !== false, active: page.active !== false,
      language: LANGUAGES.includes(page.language) ? page.language : "en",
      target: page.target ? { connectionId: String(page.target.connectionId), calendarId: page.target.calendarId } : null,
      ready: Boolean(connection && canWrite(connection.scope) && connection.status !== "revoked"),
      upcoming: upcoming.filter((entry) => String(entry.pageId) === String(page._id)).slice(0, 10)
        .map((entry) => ({ start: entry.start, end: entry.end, name: entry.name, email: entry.email, answer: entry.status === "declined" ? "declined" : entry.guestStatus || "needsAction" })),
    };
  }

  async function pageSettings(user, body) {
    const settings = {};
    if (body.name !== undefined) settings.name = cleanName(body.name, "Meeting");
    if (body.description !== undefined) settings.description = String(body.description || "").trim().slice(0, 500);
    if (body.durations !== undefined) {
      const durations = Array.isArray(body.durations) ? [...new Set(body.durations.map(Number))].filter((value) => DURATIONS.includes(value)).sort((a, b) => a - b) : [];
      if (!durations.length || durations.length !== new Set(body.durations).size) throw new HttpError(400, `Choose durations among ${DURATIONS.join(", ")} minutes.`);
      settings.durations = durations;
    }
    if (body.hours !== undefined) {
      const hours = cleanHours(body.hours);
      if (!hours) throw new HttpError(400, "Each day takes up to four time ranges that do not overlap, each ending after it starts.");
      settings.hours = hours;
    }
    if (body.timeZone !== undefined) {
      if (!isZone(body.timeZone)) throw new HttpError(400, "Choose a time zone.");
      settings.timeZone = body.timeZone;
    }
    for (const [key, allowed] of [["noticeMinutes", NOTICE], ["daysAhead", AHEAD], ["bufferMinutes", BUFFERS]]) {
      if (body[key] === undefined) continue;
      if (!allowed.includes(Number(body[key]))) throw new HttpError(400, "Choose one of the offered values.");
      settings[key] = Number(body[key]);
    }
    if (body.meet !== undefined) settings.meet = Boolean(body.meet);
    // Every page has one language, the owner's choice: the page opens in it and the guest's emails are written in it.
    if (body.language !== undefined) {
      if (!LANGUAGES.includes(body.language)) throw new HttpError(400, "A page speaks Italian, English, Spanish or French.");
      settings.language = body.language;
    }
    if (body.active !== undefined) settings.active = Boolean(body.active);
    // The API takes a slug as it is, never fixing it up: the app normalizes while the owner types.
    if (body.slug !== undefined) {
      const slug = body.slug === null ? "" : body.slug;
      if (slug === "") settings.slug = null;
      else {
        const problem = slugProblem(slug);
        if (problem) throw new HttpError(400, problem);
        const taken = await db.pages.findOne({ slug, userId: { $ne: user._id } }) || await db.pages.findOne({ slug, userId: user._id, _id: { $ne: body._pageId } });
        if (taken) throw new HttpError(409, "Someone already uses this address: choose another.");
        settings.slug = slug;
      }
    }
    if (body.target !== undefined) {
      if (body.target === null) settings.target = null;
      else {
        const connection = await db.connections.findOne({ _id: objectId(body.target?.connectionId), userId: user._id });
        if (!connection) throw new HttpError(404, "Connect this Google account first.");
        if (!canWrite(connection.scope)) throw new HttpError(409, "Let ubercal add events to this account first.");
        let calendars;
        try { calendars = await google.calendars(await accessToken(context, connection)); } catch (error) { throw new HttpError(502, error.message); }
        const calendar = calendars.find((entry) => entry.id === String(body.target.calendarId || ""));
        if (!calendar || calendar.access !== "owner") throw new HttpError(400, "Bookings go into a calendar you own.");
        settings.target = { connectionId: connection._id, calendarId: calendar.id };
      }
    }
    return settings;
  }

  async function createPage(user, body) {
    if ((await db.pages.countDocuments({ userId: user._id })) >= LIMITS.pages) throw new HttpError(400, `You can have ${LIMITS.pages} booking pages.`);
    const writer = (await db.connections.find({ userId: user._id, status: { $ne: "revoked" } }).toArray()).find((connection) => canWrite(connection.scope));
    const page = {
      userId: user._id, token: token(), name: "30 minute meeting", description: "", durations: [30], hours: DEFAULT_HOURS,
      timeZone: isZone(body.timeZone) ? body.timeZone : "UTC", language: "en", noticeMinutes: 240, daysAhead: 30, bufferMinutes: 0, meet: true, active: true,
      target: writer ? { connectionId: writer._id, calendarId: writer.email } : null, createdAt: new Date(context.now()),
      ...(await pageSettings(user, { ...body, timeZone: undefined })),
    };
    await db.pages.insertOne(page);
  }

  async function createFeed(user, body) {
    if ((await db.feeds.countDocuments({ userId: user._id })) >= LIMITS.feeds) throw new HttpError(400, `You can have ${LIMITS.feeds} feeds.`);
    const now = new Date(context.now());
    // A new link shows what happens from the day it is made onwards, with no end.
    const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    const feed = { userId: user._id, token: token(), name: "My calendars", calendars: {}, others: "full", language: "en", from: today, until: null, createdAt: now, ...(await feedSettings(user, body, { from: today, until: null })) };
    const { insertedId } = await db.feeds.insertOne(feed);
    return buildFeed(db, { ...feed, _id: insertedId }, context.now());
  }

  async function ownSource(user, id) {
    const source = await db.sources.findOne({ _id: objectId(id), userId: user._id });
    if (!source) throw new HttpError(404, "This calendar is not in your list.");
    return source;
  }

  async function removeSources(user, filter) {
    const sources = await db.sources.find({ ...filter, userId: user._id }, { projection: { _id: 1 } }).toArray();
    const ids = sources.map((source) => source._id);
    if (!ids.length) return;
    await db.events.deleteMany({ sourceId: { $in: ids } });
    await db.sources.deleteMany({ _id: { $in: ids } });
    await db.feeds.updateMany({ userId: user._id }, { $unset: Object.fromEntries(ids.map((id) => [`calendars.${id}`, ""])) });
  }

  async function addSource(user, body) {
    if ((await db.sources.countDocuments({ userId: user._id })) >= LIMITS.sources) throw new HttpError(400, `You can merge up to ${LIMITS.sources} calendars.`);
    const now = new Date(context.now());
    let source;
    if (body.kind === "google") {
      const connection = await db.connections.findOne({ _id: objectId(body.connectionId), userId: user._id });
      if (!connection) throw new HttpError(404, "Connect this Google account first.");
      const calendarId = String(body.calendarId || "");
      if (await db.sources.findOne({ userId: user._id, connectionId: connection._id, calendarId })) throw new HttpError(409, "This calendar is already in your list.");
      const calendars = await google.calendars(await accessToken(context, connection));
      const calendar = calendars.find((entry) => entry.id === calendarId);
      if (!calendar) throw new HttpError(404, `${connection.email} cannot see this calendar.`);
      source = { userId: user._id, kind: "google", name: cleanName(body.name, calendar.name), connectionId: connection._id, calendarId, color: calendar.color, timeZone: calendar.timeZone, enabled: true, status: "pending", createdAt: now };
    } else if (body.kind === "link") {
      let url;
      try { url = normalizeUrl(body.url, { allowPrivate: context.allowPrivate }); } catch (error) { throw new HttpError(400, error.message); }
      const urlHash = createHash("sha256").update(`${user._id}\n${url}`).digest("base64url");
      if (await db.sources.findOne({ userId: user._id, urlHash })) throw new HttpError(409, "This link is already in your list.");
      source = { userId: user._id, kind: "link", name: cleanName(body.name, url.hostname), url: seal(dataKey, url.toString()), urlHash, host: url.hostname, enabled: true, status: "pending", createdAt: now };
    } else {
      throw new HttpError(400, "Add a Google calendar or a calendar link.");
    }
    const { insertedId } = await db.sources.insertOne(source);
    source._id = insertedId;
    await syncSource(context, source);
    if (source.kind === "link") {
      // A link that cannot be read the first time is not kept: the person sees why at once.
      const synced = await db.sources.findOne({ _id: insertedId });
      if (synced.status === "error") {
        await removeSources(user, { _id: insertedId });
        throw new HttpError(400, synced.error);
      }
      if (!body.name && synced.calendarName) await db.sources.updateOne({ _id: insertedId }, { $set: { name: cleanName(synced.calendarName, source.name) } });
    }
    await rebuildFeeds(context, [user._id]);
    return sourceView(await db.sources.findOne({ _id: insertedId }));
  }

  async function startGoogle(res, { purpose, next = "/app", loginHint = "", write = false, language = "" }) {
    if (!google.configured) return redirect(res, `/?problem=${encodeURIComponent("Google sign-in is not open yet. Try again soon.")}`);
    const state = token(18);
    const verifier = randomBytes(48).toString("base64url");
    const flow = signJson(sessionKey, { state, verifier, purpose, next, write, exp: context.now() + 10 * 60000 });
    const calendar = purpose === "calendar";
    const scopes = calendar ? (write ? [...CALENDAR_SCOPES, WRITE_SCOPE] : CALENDAR_SCOPES) : SIGN_IN_SCOPES;
    const location = google.authorizeUrl({ scopes, state, verifier, redirectUri, offline: calendar, loginHint, selectAccount: !calendar, language: LANGUAGES.includes(language) ? language : "" });
    redirect(res, location, { "Set-Cookie": cookie(OAUTH, flow, { maxAge: 600, path: "/auth" }) });
  }

  async function finishGoogle(req, res, url) {
    const flow = verifyJson(sessionKey, parseCookies(req.headers.cookie)[OAUTH], context.now());
    const clear = cookie(OAUTH, "", { maxAge: 0, path: "/auth" });
    const back = (where, problem) => {
      const [route, hash = ""] = where.split("#");
      redirect(res, `${route}${route.includes("?") ? "&" : "?"}problem=${encodeURIComponent(problem)}${hash ? `#${hash}` : ""}`, { "Set-Cookie": clear });
    };
    if (!flow || flow.state !== url.searchParams.get("state")) return back("/", "The sign-in took too long or was opened twice: try again.");
    if (url.searchParams.get("error")) return back(flow.purpose === "calendar" ? "/app" : "/", flow.purpose === "calendar" ? "Google did not share the calendars." : "Google sign-in was cancelled.");
    let granted;
    try {
      granted = await google.exchangeCode({ code: url.searchParams.get("code") || "", verifier: flow.verifier, redirectUri });
    } catch (error) {
      context.log?.("google code exchange failed", error?.code || error?.message);
      return back("/", "Google did not confirm the sign-in: try again.");
    }
    const claims = granted.claims;
    if (!claims.sub || !claims.email || claims.email_verified === false) return back("/", "This Google account has no verified email.");
    const now = new Date(context.now());
    if (flow.purpose === "calendar") {
      const user = await currentUser(req);
      if (!user) return back("/", "Sign in first.");
      if (!granted.scope.includes("calendar.readonly")) return back("/app", "ubercal can only merge calendars Google lets it read: tick the calendar box.");
      const existing = await db.connections.findOne({ userId: user._id, googleSub: claims.sub });
      if (!granted.refreshToken && !existing) return back("/app", "Google did not give lasting access: remove ubercal from your Google account's apps and connect again.");
      const fields = {
        email: claims.email, status: "ok", accessToken: seal(dataKey, granted.accessToken), accessExpiresAt: new Date(context.now() + granted.expiresIn * 1000), scope: granted.scope, updatedAt: now,
        ...(granted.refreshToken ? { refreshToken: seal(dataKey, granted.refreshToken) } : {}),
      };
      const connection = await db.connections.findOneAndUpdate(
        { userId: user._id, googleSub: claims.sub },
        { $set: fields, $setOnInsert: { createdAt: now } },
        { upsert: true, returnDocument: "after" },
      );
      if (existing) await db.sources.updateMany({ connectionId: connection._id }, { $set: { status: "pending", error: "" } });
      if (flow.write) {
        if (!canWrite(granted.scope)) return back("/app#book", "ubercal can only add booked meetings when Google lets it: tick the box to add events.");
        await db.pages.updateMany({ userId: user._id, target: null }, { $set: { target: { connectionId: connection._id, calendarId: claims.email } } });
        return redirect(res, `/app?connected=${connection._id}&write=1#book`, { "Set-Cookie": clear });
      }
      return redirect(res, `/app?connected=${connection._id}`, { "Set-Cookie": clear });
    }
    const user = await enroll(claims);
    const session = signJson(sessionKey, { sub: String(claims.sub), email: user.email, name: user.name, picture: user.picture, exp: context.now() + SESSION_DAYS * 86400000 });
    const next = typeof flow.next === "string" && flow.next.startsWith("/") && !flow.next.startsWith("//") ? flow.next : "/app";
    res.writeHead(302, { Location: next, "Cache-Control": "no-store", "Set-Cookie": [clear, sessionCookie(session, SESSION_DAYS * 86400)] });
    res.end();
  }

  async function serveFeed(req, res, feedToken) {
    let feed = await db.feeds.findOne({ token: feedToken });
    if (!feed) return send(res, 404, "No calendar at this link. It may have been replaced by a new link.");
    // A calendar app is asking now: its calendars are read first when the last read is over a minute old.
    if (await freshenFeed(context, feed)) feed = (await db.feeds.findOne({ _id: feed._id })) || feed;
    let built = feed;
    if (!feed.ics) built = (await buildFeed(db, feed, context.now())) || feed;
    if (!built.ics) return send(res, 503, "This calendar is not ready yet.");
    if (!feed.fetchedAt || context.now() - feed.fetchedAt.getTime() > 60000) {
      db.feeds.updateOne({ _id: feed._id }, { $set: { fetchedAt: new Date(context.now()) } }).catch(() => {});
    }
    const headers = {
      "Content-Type": "text/calendar; charset=utf-8", ETag: built.etag, "Cache-Control": "private, max-age=300",
      "Content-Disposition": `inline; filename="${(feed.name || "ubercal").replace(/[^A-Za-z0-9 ._-]/g, "").trim() || "ubercal"}.ics"`,
      "X-Content-Type-Options": "nosniff", "X-Robots-Tag": "noindex",
    };
    if (req.headers["if-none-match"] === built.etag) {
      res.writeHead(304, headers);
      return res.end();
    }
    res.writeHead(200, headers);
    res.end(req.method === "HEAD" ? undefined : built.ics);
  }

  async function assetVersion(asset) {
    try {
      const info = await stat(join(webDir, asset));
      return `${info.size.toString(36)}${Math.floor(info.mtimeMs).toString(36)}`;
    } catch {
      return "";
    }
  }

  async function serveFile(req, res, relative, { page = false } = {}) {
    const path = normalize(join(webDir, relative));
    if (!path.startsWith(webDir + sep)) return send(res, 404, "Not found.");
    let body;
    let info;
    try {
      info = await stat(path);
      if (!info.isFile()) throw new Error();
      body = await readFile(path);
    } catch {
      return send(res, 404, "Not found.");
    }
    const type = MIME[extname(path)] || "application/octet-stream";
    // Pages, styles and scripts are checked again on every visit (a 304 when unchanged), so a deploy never mixes old and new files.
    const cache = extname(path) === ".woff2" ? "public, max-age=31536000, immutable" : "no-cache";
    let etag = `"${info.size.toString(36)}-${Math.floor(info.mtimeMs).toString(36)}"`;
    if (page) {
      // Each style and script a page names carries its version, so no browser keeps an older copy under the same address.
      let text = body.toString("utf8");
      const assets = [...new Set(text.match(/\/static\/[a-z-]+\.(?:css|js)(?=")/g) || [])];
      for (const asset of assets) {
        const version = await assetVersion(asset);
        if (version) text = text.split(`${asset}"`).join(`${asset}?v=${version}"`);
      }
      body = Buffer.from(text);
      etag = `"${createHash("sha256").update(body).digest("base64url").slice(0, 22)}"`;
    }
    const headers = { "Content-Type": type, "Cache-Control": cache, ETag: etag, ...(page ? PAGE_HEADERS : { "X-Content-Type-Options": "nosniff" }) };
    if (req.headers["if-none-match"] === etag) {
      res.writeHead(304, headers);
      return res.end();
    }
    res.writeHead(200, headers);
    res.end(req.method === "HEAD" ? undefined : body);
  }


  /* ---------- booking pages, as the people who book see them ---------- */

  const BUSY_TTL = 60000;
  async function busyFor(page, from, to) {
    const cache = (context.busyCache ||= new Map());
    const key = String(page.userId);
    const now = context.now();
    let entry = cache.get(key);
    if (!entry || entry.at < now - BUSY_TTL || entry.from > from || entry.to < to) {
      const span = [Math.min(from, now - 86400000), Math.max(to, now + 92 * 86400000)];
      entry = { at: now, from: span[0], to: span[1], busy: await busyBetween(db, page.userId, span[0], span[1], now) };
      cache.set(key, entry);
    }
    return entry.busy;
  }

  async function publicPage(address) {
    const page = await db.pages.findOne({ $or: [{ token: address }, { slug: String(address).toLowerCase() }], active: { $ne: false } });
    if (!page) throw new HttpError(404, "There is no booking page at this link.");
    return page;
  }

  async function bookingTarget(page) {
    if (!page.target) return null;
    const connection = await db.connections.findOne({ _id: page.target.connectionId, userId: page.userId });
    return connection && canWrite(connection.scope) && connection.status !== "revoked" ? connection : null;
  }

  // One booking at a time per owner, so two people never take the same slot.
  const bookingQueue = new Map();
  function oneAtATime(key, work) {
    const previous = bookingQueue.get(key) || Promise.resolve();
    const next = previous.catch(() => {}).then(work);
    const settled = next.catch(() => {});
    bookingQueue.set(key, settled);
    settled.then(() => { if (bookingQueue.get(key) === settled) bookingQueue.delete(key); });
    return next;
  }

  async function bookingRoute(req, res, url, pageToken, action) {
    const page = await publicPage(pageToken);
    if (action === "info" && req.method === "GET") {
      const owner = await db.users.findOne({ _id: page.userId });
      return send(res, 200, {
        name: page.name, description: page.description || "", durations: page.durations, timeZone: page.timeZone, daysAhead: page.daysAhead, meet: page.meet !== false,
        language: LANGUAGES.includes(page.language) ? page.language : "en",
        owner: { name: owner?.name || owner?.email?.split("@")[0] || "", picture: owner?.picture || "" }, ready: Boolean(await bookingTarget(page)),
      });
    }
    if (action === "slots" && req.method === "GET") {
      const duration = Number(url.searchParams.get("duration"));
      const from = Date.parse(url.searchParams.get("from") || "");
      const to = Date.parse(url.searchParams.get("to") || "");
      if (!page.durations.includes(duration)) throw new HttpError(400, "Choose one of the offered durations.");
      if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from || to - from > 45 * 86400000) throw new HttpError(400, "Ask for up to six weeks at a time.");
      const slots = freeSlots({ page, busy: await busyFor(page, from, to), now: context.now(), from, to, duration });
      return send(res, 200, { slots: slots.map((at) => new Date(at).toISOString()) }, { "Cache-Control": "no-store" });
    }
    if (action === "reserve" && req.method === "POST") {
      const from = req.headers.origin;
      if (from && from !== origin) throw new HttpError(403, "Wrong origin.");
      const body = await readJson(req);
      const duration = Number(body.duration);
      const start = Date.parse(body.start || "");
      const name = String(body.name || "").replace(/\s+/g, " ").trim().slice(0, 100);
      const email = String(body.email || "").trim().toLowerCase();
      const notes = String(body.notes || "").trim().slice(0, 2000);
      const guestZone = isZone(body.timeZone) ? body.timeZone : "";
      const language = LANGUAGES.includes(body.language) ? body.language : "en";
      if (!page.durations.includes(duration) || !Number.isFinite(start)) throw new HttpError(400, "Choose a time from the list.");
      if (!name) throw new HttpError(400, "Write your name.");
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) || email.length > 200) throw new HttpError(400, "Write an email address that works: the invitation goes there.");
      throttle(`book:${page._id}`, 12, 3600000);
      throttle(`book:${page._id}:${email}`, 3, 86400000);
      const connection = await bookingTarget(page);
      if (!connection) throw new HttpError(409, "This booking page is not open yet.");
      return oneAtATime(String(page.userId), async () => {
        context.busyCache?.delete(String(page.userId));
        const free = freeSlots({ page, busy: await busyFor(page, start - 86400000, start + 86400000), now: context.now(), from: start, to: start + 1, duration });
        if (!free.includes(start)) throw new HttpError(409, "Someone took this time a moment ago: choose another.");
        const end = start + duration * 60000;
        const now = new Date(context.now());
        const { insertedId } = await db.appointments.insertOne({ userId: page.userId, pageId: page._id, start: new Date(start), end: new Date(end), name, email, notes, guestZone, language,
          connectionId: connection._id, calendarId: page.target.calendarId, guestStatus: "needsAction", status: "pending", createdAt: now });
        let event;
        try {
          const owner = await db.users.findOne({ _id: page.userId });
          event = await google.insertEvent(await accessToken(context, connection), page.target.calendarId, {
            summary: `${page.name}: ${name}`,
            description: `${notes ? `${notes}\n\n` : ""}Booked by ${name} <${email}> through ubercal (${publicUrl}).`,
            start: { dateTime: new Date(start).toISOString(), timeZone: page.timeZone },
            end: { dateTime: new Date(end).toISOString(), timeZone: page.timeZone },
            attendees: [{ email, displayName: name }, ...(owner?.email ? [{ email: connection.email, self: true, responseStatus: "accepted" }] : [])],
            ...(page.meet !== false ? { conferenceData: { createRequest: { requestId: String(insertedId), conferenceSolutionKey: { type: "hangoutsMeet" } } } } : {}),
            reminders: { useDefault: true },
          }, { meet: page.meet !== false });
        } catch (error) {
          await db.appointments.deleteOne({ _id: insertedId });
          context.log?.("booking failed", String(page._id), error?.status || "", error?.code || error?.message);
          throw new HttpError(502, "Google Calendar did not take the booking: try again, or choose another time.");
        }
        const meet = event.hangoutLink || event.conferenceData?.entryPoints?.find((entry) => entry.entryPointType === "video")?.uri || "";
        await db.appointments.updateOne({ _id: insertedId }, { $set: { status: "confirmed", eventId: String(event.id || ""), meet } });
        notifyBooking(context, insertedId).catch((error) => context.log?.("booking mail failed", error?.message || error));
        context.busyCache?.delete(String(page.userId));
        // The new event reaches the owner's merged calendar on the next read; read its calendar now.
        db.sources.find({ userId: page.userId, connectionId: connection._id, calendarId: page.target.calendarId }).toArray()
          .then((sources) => Promise.all(sources.map((source) => syncSource(context, source)))).then(() => rebuildFeeds(context, [page.userId])).catch(() => {});
        return send(res, 201, { start: new Date(start).toISOString(), end: new Date(end).toISOString(), meet, name: page.name });
      });
    }
    throw new HttpError(404, "Not found.");
  }

  async function api(req, res, url, user) {
    const method = req.method;
    const parts = url.pathname.split("/").filter(Boolean).slice(1);
    if (method !== "GET") {
      const from = req.headers.origin;
      if (from && from !== origin) throw new HttpError(403, "Wrong origin.");
    }
    // A request with nothing to say (read now, new address) carries no body; one that does must be JSON.
    const empty = !req.headers["content-type"] && !Number(req.headers["content-length"] || 0) && !req.headers["transfer-encoding"];
    const body = ["POST", "PATCH", "PUT"].includes(method) && !empty ? await readJson(req) : {};
    const [area, id, action] = parts;
    if (area === "me" && method === "GET") return send(res, 200, await state(user));
    if (area === "calendar" && method === "GET") {
      // The merged calendar as it is, or as one share link shows it, expanded between two instants.
      const from = Date.parse(url.searchParams.get("from") || "");
      const to = Date.parse(url.searchParams.get("to") || "");
      if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from || to - from > 62 * 86400000) throw new HttpError(400, "Ask for up to two months at a time.");
      let feed = { userId: user._id, name: "Everything", calendars: {}, others: "full", pastDays: 0 };
      const link = url.searchParams.get("link");
      if (link) {
        feed = await db.feeds.findOne({ _id: objectId(link), userId: user._id }, { projection: { ics: 0 } });
        if (!feed) throw new HttpError(404, "This share link is not yours.");
      }
      const { ics } = await renderFeed(db, feed, context.now(), { annotate: true });
      return send(res, 200, { occurrences: occurrences(ics, from, to), link: link || null });
    }
    if (area === "account" && method === "DELETE") {
      for (const connection of await db.connections.find({ userId: user._id }).toArray()) {
        try { await google.revoke(open(dataKey, connection.refreshToken)); } catch {}
      }
      await removeSources(user, {});
      await Promise.all([
        db.feeds.deleteMany({ userId: user._id }), db.pages.deleteMany({ userId: user._id }), db.appointments.deleteMany({ userId: user._id }),
        db.connections.deleteMany({ userId: user._id }), db.oauthTokens.deleteMany({ userId: user._id }), db.users.deleteOne({ _id: user._id }),
      ]);
      return send(res, 200, { ok: true }, { "Set-Cookie": sessionCookie("", 0) });
    }
    if (area === "connections" && id) {
      const connection = await db.connections.findOne({ _id: objectId(id), userId: user._id });
      if (!connection) throw new HttpError(404, "This Google account is not connected.");
      if (action === "calendars" && method === "GET") {
        let calendars;
        try {
          calendars = await google.calendars(await accessToken(context, connection));
        } catch (error) {
          throw new HttpError(502, error instanceof GoogleError ? `Google Calendar: ${error.message}` : error.message);
        }
        const added = new Map((await db.sources.find({ userId: user._id, connectionId: connection._id }).toArray()).map((source) => [source.calendarId, String(source._id)]));
        return send(res, 200, { calendars: calendars.map((calendar) => ({ ...calendar, sourceId: added.get(calendar.id) || null })) });
      }
      if (!action && method === "DELETE") {
        try { await google.revoke(open(dataKey, connection.refreshToken)); } catch {}
        await removeSources(user, { connectionId: connection._id });
        await db.connections.deleteOne({ _id: connection._id });
        await rebuildFeeds(context, [user._id]);
        return send(res, 200, await state(user));
      }
    }
    if (area === "sources") {
      if (!id && method === "POST") {
        throttle(`add:${user._id}`, 12, 60000);
        const source = await addSource(user, body);
        return send(res, 201, { source, state: await state(user) });
      }
      if (id && !action && method === "PATCH") {
        const source = await ownSource(user, id);
        const update = {};
        if (body.name !== undefined) update.name = cleanName(body.name, source.name);
        if (body.enabled !== undefined) update.enabled = Boolean(body.enabled);
        await db.sources.updateOne({ _id: source._id }, { $set: update });
        if (update.enabled === true && source.enabled === false) await syncSource(context, { ...source, ...update });
        await rebuildFeeds(context, [user._id]);
        return send(res, 200, await state(user));
      }
      if (id && !action && method === "DELETE") {
        await ownSource(user, id);
        await removeSources(user, { _id: objectId(id) });
        await rebuildFeeds(context, [user._id]);
        return send(res, 200, await state(user));
      }
      if (id && action === "sync" && method === "POST") {
        const source = await ownSource(user, id);
        if (source.syncedAt && context.now() - source.syncedAt.getTime() < 30000) throw new HttpError(429, "This calendar was read a moment ago.");
        throttle(`sync:${user._id}`, 10, 60000);
        await syncSource(context, source);
        await rebuildFeeds(context, [user._id]);
        return send(res, 200, await state(user));
      }
    }
    if (area === "slugs" && id && method === "GET") {
      const slug = String(id);
      const problem = slugProblem(slug);
      const taken = !problem && await db.pages.findOne({ slug, userId: { $ne: user._id } });
      return send(res, 200, { slug, available: !problem && !taken, problem: problem || (taken ? "Someone already uses this address." : "") });
    }
    if (area === "pages") {
      if (!id && method === "POST") {
        await createPage(user, body);
        return send(res, 201, await state(user));
      }
      const page = id ? await db.pages.findOne({ _id: objectId(id), userId: user._id }) : null;
      if (id && !page) throw new HttpError(404, "This booking page is not yours.");
      if (page && !action && method === "PATCH") {
        try {
          await db.pages.updateOne({ _id: page._id }, { $set: await pageSettings(user, { ...body, _pageId: page._id }) });
        } catch (error) {
          if (error?.code === 11000) throw new HttpError(409, "Someone already uses this address: choose another.");
          throw error;
        }
        context.busyCache?.delete(String(user._id));
        return send(res, 200, await state(user));
      }
      if (page && action === "rotate" && method === "POST") {
        await db.pages.updateOne({ _id: page._id }, { $set: { token: token() } });
        return send(res, 200, await state(user));
      }
      if (page && !action && method === "DELETE") {
        await db.pages.deleteOne({ _id: page._id });
        return send(res, 200, await state(user));
      }
    }
    if (area === "feeds") {
      if (!id && method === "POST") {
        await createFeed(user, body);
        return send(res, 201, await state(user));
      }
      const feed = id ? await db.feeds.findOne({ _id: objectId(id), userId: user._id }) : null;
      if (id && !feed) throw new HttpError(404, "This feed is not yours.");
      if (feed && !action && method === "PATCH") {
        const settings = await feedSettings(user, body, feed);
        await db.feeds.updateOne({ _id: feed._id }, { $set: settings });
        await buildFeed(db, { ...feed, ...settings }, context.now());
        return send(res, 200, await state(user));
      }
      if (feed && action === "rotate" && method === "POST") {
        await db.feeds.updateOne({ _id: feed._id }, { $set: { token: token(), fetchedAt: null } });
        return send(res, 200, await state(user));
      }
      if (feed && !action && method === "DELETE") {
        await db.feeds.deleteOne({ _id: feed._id });
        return send(res, 200, await state(user));
      }
    }
    throw new HttpError(404, "Not found.");
  }

  /* ---------- apps acting for the person: OAuth and MCP ---------- */

  const clientIp = (req) => String(req.headers["x-forwarded-for"] || "").split(",")[0].trim() || req.socket.remoteAddress || "";
  const oauthError = (res, error) => send(res, error.status || 400, { error: error.code, error_description: error.message }, OPEN);
  const consentHeaders = (redirectUri) => ({ ...PAGE_HEADERS, "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store",
    // The form's answer is a redirect to the app: the browser allows it only when form-action names the app's origin.
    "Content-Security-Policy": PAGE_HEADERS["Content-Security-Policy"].replace("form-action 'self'", `form-action 'self'${redirectUri ? ` ${new URL(redirectUri).origin}` : ""}`) });
  const html = (res, status, body, headers) => { res.writeHead(status, headers); res.end(body); };

  async function oauthRoute(req, res, url, path) {
    if (req.method === "OPTIONS") { res.writeHead(204, OPEN); return res.end(); }
    if (/^\/\.well-known\/oauth-authorization-server(?:\/mcp)?$/.test(path) && req.method === "GET") return send(res, 200, oauth.metadata(), { ...OPEN, "Cache-Control": "public, max-age=3600" });
    if (/^\/\.well-known\/oauth-protected-resource(?:\/mcp)?$/.test(path) && req.method === "GET") return send(res, 200, oauth.resourceMetadata(), { ...OPEN, "Cache-Control": "public, max-age=3600" });
    if (path === "/oauth/register" && req.method === "POST") {
      try {
        throttle(`register:${clientIp(req)}`, 20, 3600000);
        return send(res, 201, await oauth.register(await readForm(req)), OPEN);
      } catch (error) {
        if (error instanceof OAuthError) return oauthError(res, error);
        if (error instanceof HttpError) return send(res, error.status, { error: error.status === 429 ? "slow_down" : "invalid_client_metadata", error_description: error.message }, OPEN);
        throw error;
      }
    }
    if (path === "/oauth/token" && req.method === "POST") {
      try {
        throttle(`token:${clientIp(req)}`, 120, 60000);
        return send(res, 200, await oauth.exchange(await readForm(req)), { ...OPEN, Pragma: "no-cache" });
      } catch (error) {
        if (error instanceof OAuthError) return oauthError(res, error);
        if (error instanceof HttpError) return send(res, error.status, { error: "invalid_request", error_description: error.message }, OPEN);
        throw error;
      }
    }
    if (path === "/oauth/revoke" && req.method === "POST") {
      await oauth.revoke(await readForm(req));
      return send(res, 200, {}, OPEN);
    }
    if (path === "/oauth/authorize" && req.method === "GET") {
      const checked = await oauth.authorization(Object.fromEntries(url.searchParams));
      if (checked.page) return html(res, 400, problemPage(checked.page), consentHeaders(""));
      if (checked.redirect) return redirect(res, checked.redirect);
      const user = await currentUser(req);
      if (!user) return redirect(res, `/auth/google?next=${encodeURIComponent(`${path}${url.search}`)}`);
      const request = signJson(sessionKey, { ...checked.request, sub: user.googleSub, exp: context.now() + 10 * 60000 });
      const canAdd = (await db.connections.find({ userId: user._id, status: { $ne: "revoked" } }, { projection: { scope: 1 } }).toArray()).some((item) => canWrite(item.scope));
      return html(res, 200, consentPage({ clientName: checked.request.clientName, redirectHost: new URL(checked.request.redirectUri).host, email: user.email, request, canAdd }), consentHeaders(checked.request.redirectUri));
    }
    if (path === "/oauth/authorize" && req.method === "POST") {
      const from = req.headers.origin;
      if (from && from !== origin) throw new HttpError(403, "Wrong origin.");
      const form = await readForm(req);
      const request = verifyJson(sessionKey, form.request, context.now());
      const user = await currentUser(req);
      if (!request || !user || String(user.googleSub) !== String(request.sub)) return html(res, 400, problemPage("This page waited too long or was opened as someone else. Start again from the app."), consentHeaders(""));
      if (form.decision !== "allow") {
        const back = new URL(request.redirectUri);
        for (const [key, value] of Object.entries({ error: "access_denied", error_description: "The person did not allow it.", state: request.state, iss: publicUrl })) if (value !== undefined) back.searchParams.set(key, value);
        return redirect(res, back.href);
      }
      return redirect(res, await oauth.issueCode(user, request));
    }
    throw new HttpError(404, "Not found.");
  }

  async function mcpRoute(req, res) {
    if (req.method === "OPTIONS") { res.writeHead(204, OPEN); return res.end(); }
    const challenge = (error) => `Bearer resource_metadata="${publicUrl}/.well-known/oauth-protected-resource/mcp", scope="calendar"${error ? `, error="${error}"` : ""}`;
    if (req.method !== "POST") return send(res, 405, { error: "This MCP server answers POST with JSON." }, { ...OPEN, Allow: "POST, OPTIONS" });
    const user = await oauth.authenticate(req.headers.authorization);
    if (!user) return send(res, 401, { error: "Connect ubercal first: OAuth at /.well-known/oauth-authorization-server." }, { ...OPEN, "WWW-Authenticate": challenge(req.headers.authorization ? "invalid_token" : "") });
    throttle(`mcp:${user._id}`, 120, 60000);
    let message;
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 256 * 1024) throw new HttpError(413, "Too large.");
        chunks.push(chunk);
      }
      message = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch (error) {
      if (error instanceof HttpError) throw error;
      return send(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, OPEN);
    }
    const answers = (await Promise.all((Array.isArray(message) ? message.slice(0, 20) : [message]).map((item) => mcp.handle(user, item)))).filter(Boolean);
    if (!answers.length) { res.writeHead(202, OPEN); return res.end(); }
    return send(res, 200, Array.isArray(message) ? answers : answers[0], OPEN);
  }

  async function handle(req, res) {
    const url = new URL(req.url, publicUrl);
    const path = url.pathname;
    if (path === "/healthz") return send(res, 200, "ok");
    if (path === "/mcp") return mcpRoute(req, res);
    if (path.startsWith("/oauth/") || path.startsWith("/.well-known/oauth-")) return oauthRoute(req, res, url, path);
    const feedMatch = /^\/feed\/([A-Za-z0-9_-]{16,64})(?:\.ics)?$/.exec(path);
    if (feedMatch && (req.method === "GET" || req.method === "HEAD")) return serveFeed(req, res, feedMatch[1]);
    const bookMatch = /^\/book\/([A-Za-z0-9_-]{3,64})(?:\/(info|slots|reserve))?$/.exec(path);
    if (bookMatch && !bookMatch[2] && (req.method === "GET" || req.method === "HEAD")) return serveFile(req, res, "book.html", { page: true });
    if (bookMatch && bookMatch[2]) return bookingRoute(req, res, url, bookMatch[1], bookMatch[2]);
    if (path === "/auth/google" && req.method === "GET") return startGoogle(res, { purpose: "signin", next: url.searchParams.get("next") || "/app", language: url.searchParams.get("hl") || "" });
    if (path === "/auth/google/calendar" && req.method === "GET") {
      const user = await currentUser(req);
      if (!user) return redirect(res, "/auth/google?next=/app");
      let loginHint = url.searchParams.get("hint") === "self" ? user.email : "";
      const account = url.searchParams.get("account");
      if (account) loginHint = (await db.connections.findOne({ _id: objectId(account), userId: user._id }))?.email || loginHint;
      return startGoogle(res, { purpose: "calendar", loginHint, write: url.searchParams.get("write") === "1", language: url.searchParams.get("hl") || "" });
    }
    if (path === "/auth/google/callback" && req.method === "GET") {
      const state = url.searchParams.get("state") || "";
      if (/^cora\.[A-Za-z0-9_-]{1,5000}\.[A-Za-z0-9_-]{43}$/.test(state)) {
        const next = new URL("https://connect.fluxkit.dev/connectors/google/callback");
        next.search = new URLSearchParams({ state, ...(url.searchParams.get("error") ? { error: "denied" } : { code: url.searchParams.get("code") || "" }) });
        return redirect(res, next.href);
      }
      const relay = matchOidcRelay(state);
      if (relay) {
        const next = new URL(relay.target);
        next.search = new URLSearchParams({ state, error: url.searchParams.get("error") || "cancelled" });
        return redirect(res, next.href);
      }
      return finishGoogle(req, res, url);
    }
    if (path === "/auth/google/callback" && req.method === "POST") {
      const form = await readForm(req, 32 * 1024);
      const state = String(form.state || "");
      const relay = matchOidcRelay(state);
      if (!relay) throw new HttpError(400, "Invalid state.");
      const nonce = randomBytes(16).toString("base64url");
      const escAttr = (v) => String(v || "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
      const pairs = [["state", state]];
      if (form.error) pairs.push(["error", String(form.error)]);
      else if (form.id_token) pairs.push(["id_token", String(form.id_token)]);
      const inputs = pairs.map(([k, v]) => `<input type="hidden" name="${k}" value="${escAttr(v)}">`).join("");
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; form-action ${relay.formAction}; frame-ancestors 'none'; base-uri 'none'`,
      });
      return res.end(`<!doctype html><meta charset="utf-8"><title>${escAttr(relay.title)}</title><form method="post" action="${relay.target}">${inputs}<noscript><button type="submit">Continue to ${escAttr(relay.title)}</button></noscript></form><script nonce="${nonce}">document.forms[0].submit();</script>`);
    }
    if (path === "/auth/session" && req.method === "GET") return send(res, 200, { signedIn: Boolean(await currentUser(req)) });
    if (path === "/auth/logout" && req.method === "POST") {
      const from = req.headers.origin;
      if (from && from !== origin) throw new HttpError(403, "Wrong origin.");
      return redirect(res, "/", { "Set-Cookie": sessionCookie("", 0) });
    }
    if (path.startsWith("/api/")) {
      const user = await currentUser(req);
      if (!user) throw new HttpError(401, "Sign in with Google.");
      return api(req, res, url, user);
    }
    if (req.method !== "GET" && req.method !== "HEAD") throw new HttpError(405, "Not allowed.");
    if (path === "/" || path === "/index.html") return serveFile(req, res, "index.html", { page: true });
    if (path === "/app") {
      if (!(await currentUser(req))) return redirect(res, "/auth/google?next=/app");
      return serveFile(req, res, "app.html", { page: true });
    }
    if (/^\/[a-z0-9-]+\.(?:svg|png|ico|txt|webmanifest)$/.test(path)) return serveFile(req, res, path.slice(1));
    // A booking page's short address.
    const short = /^\/([a-z0-9][a-z0-9-]{1,38}[a-z0-9])\/?$/.exec(path.toLowerCase());
    if (short && await db.pages.findOne({ slug: short[1], active: { $ne: false } }, { projection: { _id: 1 } })) return serveFile(req, res, "book.html", { page: true });
    if (path.startsWith("/static/")) return serveFile(req, res, path.slice(1));
    throw new HttpError(404, "Not found.");
  }

  return http.createServer((req, res) => {
    handle(req, res).catch((error) => {
      if (res.headersSent) return res.destroy();
      if (error instanceof HttpError) return send(res, error.status, { error: error.message });
      // A feed's path is its secret: logs name the route, never the token.
      context.log?.("request failed", req.method, String(req.url || "").split("?")[0].replace(/^\/feed\/.*/, "/feed/…"), error?.stack || error);
      send(res, 500, { error: "Something went wrong on our side." });
    });
  });
}
