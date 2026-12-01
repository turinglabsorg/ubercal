/**
 * ubercal as an MCP server (Streamable HTTP, JSON answers, no session): an app the person
 * authorised with OAuth (an AI agent such as Cora, Claude or ChatGPT) reads what they already
 * merged here (Google accounts, calendars and links, the merged calendar, share links, booking
 * pages and bookings), looks for free time, reads the calendars again, and adds an event to a
 * Google calendar the person owns when that account lets ubercal add events. It sees nothing
 * the person did not connect, and asks Google for nothing new.
 */
import { occurrences } from "./agenda.js";
import { busyBetween } from "./booking.js";
import { renderFeed, REFRESH_MINUTES } from "./feeds.js";
import { canWrite, GoogleError } from "./google.js";
import { accessToken, rebuildFeeds, syncSource } from "./sync.js";
import { feedWindow } from "./window.js";
import { isZone, offsetAt, wallClock, zonedToUtc } from "./tz.js";

export const PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const DAY = 86400000, MINUTE = 60000;
const EMAIL = /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[a-z]{2,}$/i;
const VERSION = "0.2.0";

export class ToolError extends Error {}
const fail = (message) => { throw new ToolError(message); };

const pad = (value, size = 2) => String(value).padStart(size, "0");
/** An instant as ISO 8601 on the wall clock of a zone, with its offset: 2026-12-01T09:00:00+01:00. */
export function isoIn(ms, zone) {
  const wall = wallClock(ms, zone), offset = offsetAt(ms, zone), sign = offset < 0 ? "-" : "+", abs = Math.abs(offset);
  return `${pad(wall.year, 4)}-${pad(wall.month)}-${pad(wall.day)}T${pad(wall.hour)}:${pad(wall.minute)}:${pad(wall.second)}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}
/** A time as the agent wrote it: ISO with an offset, or a date or wall clock time read in the zone. */
export function parseWhen(value, zone, what) {
  const text = String(value ?? "").trim();
  const local = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?$/.exec(text);
  if (local) {
    const [, year, month, day, hour = "0", minute = "0", second = "0"] = local;
    const ms = zonedToUtc({ year: Number(year), month: Number(month), day: Number(day), hour: Number(hour), minute: Number(minute), second: Number(second) }, zone);
    if (Number.isFinite(ms)) return { ms, date: !local[4] ? `${year}-${month}-${day}` : "" };
  }
  const ms = /^\d{4}-\d{2}-\d{2}T/.test(text) ? Date.parse(text) : NaN;
  if (!Number.isFinite(ms)) fail(`${what} is a date (2026-12-01) or a time (2026-12-01T09:30, or with its offset, 2026-12-01T09:30:00+01:00)`);
  return { ms, date: "" };
}
const clock = (text, what) => {
  const match = /^([01]?\d|2[0-4]):([0-5]\d)$/.exec(String(text ?? ""));
  if (!match || (Number(match[1]) === 24 && match[2] !== "00")) fail(`${what} is a time of day such as 09:00`);
  return Number(match[1]) * 60 + Number(match[2]);
};

const ZONE = { type: "string", description: "IANA time zone for the dates you give and the times answered, e.g. Europe/Rome; default the one of the person's booking pages, else UTC" };
const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

export const TOOLS = [
  { name: "get_overview", title: "What is connected",
    description: "What the person merged in ubercal: their Google accounts (and whether each lets ubercal add events), every calendar (Google calendars and .ics links, with ids, status and last read), the share links (live ICS addresses and how each shows every calendar), the booking pages and when the calendars were last read. Start here: the other tools take these ids and names.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false }, annotations: { title: "What is connected", ...READ } },
  { name: "list_events", title: "Events in the merged calendar",
    description: "The events of the person's merged calendar between two times (at most 62 days), series expanded, oldest first: title, start, end, all-day, calendar, location, description, free/busy. An event two calendars share appears once. Narrow it to some calendars, to what one share link shows, or to events whose text contains words.",
    inputSchema: { type: "object", properties: {
      from: { type: "string", description: "start: 2026-12-01 or 2026-12-01T09:00 (read in time_zone), or ISO with an offset" },
      to: { type: "string", description: "end, after from, at most 62 days later" },
      time_zone: ZONE,
      calendars: { type: "array", items: { type: "string" }, description: "only these calendars, by id or name from get_overview" },
      share_link: { type: "string", description: "only what this share link shows (busy time without details), by id or name" },
      text: { type: "string", description: "only events whose title, place or description contain these words" },
      max: { type: "integer", minimum: 1, maximum: 1000, description: "at most this many events (default 250)" },
    }, required: ["from", "to"], additionalProperties: false }, annotations: { title: "Events in the merged calendar", ...READ } },
  { name: "find_free_time", title: "Free time",
    description: "The person's free time between two times (at most 62 days) across every merged calendar and their ubercal bookings (events marked free do not count), inside daily hours, as intervals at least duration_minutes long.",
    inputSchema: { type: "object", properties: {
      from: { type: "string", description: "start: a date or time, as in list_events" }, to: { type: "string", description: "end, at most 62 days after from" },
      duration_minutes: { type: "integer", minimum: 5, maximum: 720, description: "the shortest useful interval (default 30)" },
      time_zone: ZONE,
      day_start: { type: "string", description: "daily hours start, e.g. 09:00 (default)" }, day_end: { type: "string", description: "daily hours end, e.g. 18:00 (default)" },
      weekdays: { type: "array", items: { type: "integer", minimum: 1, maximum: 7 }, description: "days to look at, 1 Monday … 7 Sunday (default 1-5)" },
    }, required: ["from", "to"], additionalProperties: false }, annotations: { title: "Free time", ...READ } },
  { name: "list_bookings", title: "Bookings",
    description: "Meetings booked through the person's ubercal booking pages: page, guest name and email, start, end, the guest's answer to Google's invitation, Meet link and the guest's notes. Default: from now on.",
    inputSchema: { type: "object", properties: { from: { type: "string", description: "default now" }, to: { type: "string", description: "default 90 days after from" }, time_zone: ZONE }, additionalProperties: false },
    annotations: { title: "Bookings", ...READ } },
  { name: "list_google_calendars", title: "Calendars of a Google account",
    description: "Every calendar one connected Google account can see, with its access (owner, writer, reader), whether it is primary and whether it is merged in ubercal. Events can be added only to calendars the account owns.",
    inputSchema: { type: "object", properties: { account: { type: "string", description: "the Google account's email or id from get_overview; optional when only one is connected" } }, additionalProperties: false },
    annotations: { title: "Calendars of a Google account", ...READ, openWorldHint: true } },
  { name: "create_event", title: "Add an event",
    description: "Adds an event to a Google calendar the person owns, through a Google account that lets ubercal add events (get_overview: can_add_events). With attendees Google emails them the invitation unless notify is false. Do it only when the person asked for this event.",
    inputSchema: { type: "object", properties: {
      account: { type: "string", description: "the Google account's email or id; optional when only one can add events" },
      calendar: { type: "string", description: "the calendar id (list_google_calendars), default the account's primary calendar" },
      title: { type: "string" },
      start: { type: "string", description: "2026-12-03T15:00 (in time_zone) or with its offset; a date alone (2026-12-03) for an all-day event" },
      end: { type: "string", description: "after start; for an all-day event the day after the last day" },
      time_zone: ZONE,
      description: { type: "string" }, location: { type: "string" },
      attendees: { type: "array", items: { type: "string" }, description: "email addresses to invite" },
      meet: { type: "boolean", description: "add a Google Meet link" },
      notify: { type: "boolean", description: "Google emails the attendees (default true)" },
    }, required: ["title", "start", "end"], additionalProperties: false },
    annotations: { title: "Add an event", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true } },
  { name: "sync_now", title: "Read the calendars again",
    description: `Reads the person's calendars again now instead of waiting for the next pass (every ${REFRESH_MINUTES} minutes), all of them or one, and answers their status. A calendar read in the last 30 seconds is skipped.`,
    inputSchema: { type: "object", properties: { calendar: { type: "string", description: "one calendar by id or name; default all" } }, additionalProperties: false },
    annotations: { title: "Read the calendars again", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true } },
];

export const INSTRUCTIONS = "ubercal merges the person's Google calendars and .ics links into one calendar. Call get_overview first: it names the accounts, calendars and links the other tools take. Times are ISO 8601; dates and times without an offset are read in time_zone. Calendars are read every few minutes: sync_now reads them at once. create_event writes into the person's Google Calendar and may email invitations: only when they asked for it.";

export function createMcp(context, { publicUrl }) {
  const { db, google, now } = context;
  const sourceName = (source, connections) => source.kind === "google" ? `${source.name} (${connections.get(String(source.connectionId))?.email || "Google"})` : `${source.name} (${source.host || "link"})`;

  async function load(user) {
    const [connections, sources, feeds, pages] = await Promise.all([
      db.connections.find({ userId: user._id }).sort({ createdAt: 1 }).toArray(),
      db.sources.find({ userId: user._id }).sort({ createdAt: 1 }).toArray(),
      db.feeds.find({ userId: user._id }, { projection: { ics: 0 } }).sort({ createdAt: 1 }).toArray(),
      db.pages.find({ userId: user._id }).sort({ createdAt: 1 }).toArray(),
    ]);
    return { connections, byConnection: new Map(connections.map((item) => [String(item._id), item])), sources, feeds, pages };
  }
  const zoneOf = (args, data) => {
    if (args.time_zone !== undefined && args.time_zone !== "") { if (!isZone(args.time_zone)) fail(`${args.time_zone} is not a time zone: use an IANA name such as Europe/Rome`); return args.time_zone; }
    return data.pages.find((page) => isZone(page.timeZone))?.timeZone || "UTC";
  };
  const pickOne = (items, value, label, what) => {
    const wanted = String(value ?? "").trim().toLowerCase();
    const found = items.filter((item) => String(item._id) === String(value).trim() || label(item).toLowerCase() === wanted || item.name?.toLowerCase?.() === wanted);
    if (found.length === 1) return found[0];
    if (found.length > 1) fail(`more than one ${what} is called "${value}": use its id (${found.map((item) => String(item._id)).join(", ")})`);
    fail(`no ${what} "${value}": get_overview lists them`);
  };
  const account = (data, value, { writing = false } = {}) => {
    const usable = data.connections.filter((item) => item.status !== "revoked" && (!writing || canWrite(item.scope)));
    if (value === undefined || value === "") {
      if (usable.length === 1) return usable[0];
      fail(usable.length ? `say which Google account: ${usable.map((item) => item.email).join(", ")}` : writing ? "no connected Google account lets ubercal add events: the person turns it on in ubercal (book tab, «let ubercal add events»)" : "no Google account is connected to ubercal");
    }
    const wanted = String(value).trim().toLowerCase();
    const connection = data.connections.find((item) => String(item._id) === String(value).trim() || item.email.toLowerCase() === wanted);
    if (!connection) fail(`no connected Google account "${value}": get_overview lists them`);
    if (connection.status === "revoked") fail(`Google no longer gives ubercal access to ${connection.email}: the person connects it again in ubercal`);
    if (writing && !canWrite(connection.scope)) fail(`${connection.email} does not let ubercal add events: the person turns it on in ubercal (book tab, «let ubercal add events»)`);
    return connection;
  };
  const range = (args, zone, { max = 62, defaultFrom, defaultDays } = {}) => {
    const from = args.from ? parseWhen(args.from, zone, "from").ms : defaultFrom;
    const to = args.to ? parseWhen(args.to, zone, "to").ms : from + defaultDays * DAY;
    if (!(to > from)) fail("to has to come after from");
    if (to - from > max * DAY) fail(`ask for at most ${max} days at a time`);
    return { from, to };
  };

  async function overview(user) {
    const data = await load(user);
    const lease = await db.leases.findOne({ _id: "sync" });
    const names = new Map(data.sources.map((source) => [String(source._id), sourceName(source, data.byConnection)]));
    const upcoming = await db.appointments.aggregate([{ $match: { userId: user._id, status: "confirmed", end: { $gt: new Date(now()) } } }, { $group: { _id: "$pageId", count: { $sum: 1 } } }]).toArray();
    const counts = new Map(upcoming.map((entry) => [String(entry._id), entry.count]));
    return {
      account: { email: user.email, name: user.name || "" },
      google_accounts: data.connections.map((item) => ({ id: String(item._id), email: item.email, status: item.status || "ok", can_add_events: canWrite(item.scope) })),
      calendars: data.sources.map((source) => ({ id: String(source._id), name: source.name, kind: source.kind === "google" ? "google" : "link",
        ...(source.kind === "google" ? { account: data.byConnection.get(String(source.connectionId))?.email || "", google_calendar_id: source.calendarId } : { host: source.host || "" }),
        merged: source.enabled !== false, status: source.status || "pending", ...(source.error ? { error: source.error } : {}), events: source.eventCount || 0, read_at: source.syncedAt || null })),
      share_links: data.feeds.map((feed) => {
        const window = feedWindow(feed, now());
        return { id: String(feed._id), name: feed.name, url: `${publicUrl}/feed/${feed.token}.ics`, others: feed.others || "full",
          calendars: Object.fromEntries(Object.entries(feed.calendars || {}).map(([id, show]) => [names.get(id) || id, show])),
          from: window.from === null ? null : new Date(window.from), until: window.until === null ? null : new Date(window.until), language: feed.language || "en" };
      }),
      booking_pages: data.pages.map((page) => ({ id: String(page._id), name: page.name, url: page.slug ? `${publicUrl}/${page.slug}` : `${publicUrl}/book/${page.token}`, open: page.active !== false,
        durations: page.durations, time_zone: page.timeZone, writes_to: page.target ? { account: data.byConnection.get(String(page.target.connectionId))?.email || "", calendar: page.target.calendarId } : null,
        upcoming_bookings: counts.get(String(page._id)) || 0 })),
      sync: { every_minutes: REFRESH_MINUTES, last_pass_at: lease?.finishedAt || null },
    };
  }

  async function listEvents(user, args) {
    const data = await load(user);
    const zone = zoneOf(args, data);
    const { from, to } = range(args, zone);
    let feed = { userId: user._id, name: "Everything", calendars: {}, others: "full", pastDays: 0 };
    if (args.share_link) {
      const chosen = pickOne(data.feeds, args.share_link, (item) => item.name, "share link");
      feed = { ...chosen, pastDays: 0 };
    } else if (Array.isArray(args.calendars) && args.calendars.length) {
      const chosen = args.calendars.map((value) => pickOne(data.sources, value, (item) => sourceName(item, data.byConnection), "calendar"));
      feed = { ...feed, others: "hidden", calendars: Object.fromEntries(chosen.map((source) => [String(source._id), "full"])) };
    }
    const names = new Map(data.sources.map((source) => [String(source._id), sourceName(source, data.byConnection)]));
    const { ics } = await renderFeed(db, feed, now(), { annotate: true });
    const words = String(args.text || "").toLowerCase().split(/\s+/).filter(Boolean);
    const found = occurrences(ics, from, to, { details: true })
      .filter((entry) => !words.length || words.every((word) => `${entry.title} ${entry.location} ${entry.description}`.toLowerCase().includes(word)));
    const max = Math.min(1000, Math.max(1, Number(args.max) || 250));
    const at = (moment) => moment.date || isoIn(Date.parse(moment.at), zone);
    return {
      time_zone: zone, from: isoIn(from, zone), to: isoIn(to, zone), count: found.length,
      events: found.slice(0, max).map((entry) => ({
        title: entry.title, start: at(entry.start), end: at(entry.end), ...(entry.allDay ? { all_day: true } : {}), calendar: names.get(entry.source) || "",
        ...(entry.location ? { location: entry.location } : {}), ...(entry.description ? { description: entry.description } : {}),
        ...(entry.free ? { free: true } : {}), ...(entry.show === "busy" ? { busy_only: true } : {}), ...(entry.status === "TENTATIVE" ? { tentative: true } : {}),
      })),
      ...(found.length > max ? { more: found.length - max, note: "Narrow the dates, the calendars or the text, or raise max, to see the rest." } : {}),
    };
  }

  async function freeTime(user, args) {
    const data = await load(user);
    const zone = zoneOf(args, data);
    const { from, to } = range(args, zone);
    const duration = Math.max(5, Math.min(720, Number(args.duration_minutes) || 30)) * MINUTE;
    const open = clock(args.day_start ?? "09:00", "day_start"), close = clock(args.day_end ?? "18:00", "day_end");
    if (close <= open) fail("day_end has to come after day_start");
    const days = new Set(Array.isArray(args.weekdays) && args.weekdays.length ? args.weekdays.map(Number) : [1, 2, 3, 4, 5]);
    const busy = (await busyBetween(db, user._id, from, to, now())).sort((a, b) => a[0] - b[0]);
    const free = [];
    const first = wallClock(from, zone);
    for (let offset = 0; offset < 64 && free.length < 200; offset += 1) {
      const date = new Date(Date.UTC(first.year, first.month - 1, first.day + offset));
      const day = { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() };
      if (zonedToUtc({ ...day, hour: 0, minute: 0 }, zone) >= to) break;
      if (!days.has(date.getUTCDay() || 7)) continue;
      let cursor = Math.max(from, zonedToUtc({ ...day, hour: Math.floor(open / 60), minute: open % 60 }, zone));
      const end = Math.min(to, zonedToUtc({ ...day, hour: Math.floor(close / 60), minute: close % 60 }, zone));
      for (const [start, stop] of busy) {
        if (stop <= cursor || start >= end) continue;
        if (start - cursor >= duration) free.push([cursor, start]);
        cursor = Math.max(cursor, stop);
        if (cursor >= end) break;
      }
      if (end - cursor >= duration) free.push([cursor, end]);
    }
    return { time_zone: zone, from: isoIn(from, zone), to: isoIn(to, zone), free: free.map(([start, end]) => ({ start: isoIn(start, zone), end: isoIn(end, zone), minutes: Math.round((end - start) / MINUTE) })) };
  }

  async function bookings(user, args) {
    const data = await load(user);
    const zone = zoneOf(args, data);
    const { from, to } = range(args, zone, { max: 366, defaultFrom: now(), defaultDays: 90 });
    const pages = new Map(data.pages.map((page) => [String(page._id), page.name]));
    const found = await db.appointments.find({ userId: user._id, status: { $in: ["confirmed", "declined", "cancelled"] }, start: { $lt: new Date(to) }, end: { $gt: new Date(from) } }).sort({ start: 1 }).limit(200).toArray();
    return { time_zone: zone, bookings: found.map((entry) => ({ page: pages.get(String(entry.pageId)) || "", guest: entry.name, email: entry.email, start: isoIn(entry.start.getTime(), zone), end: isoIn(entry.end.getTime(), zone),
      status: entry.status, answer: entry.guestStatus || "needsAction", ...(entry.meet ? { meet: entry.meet } : {}), ...(entry.notes ? { notes: entry.notes } : {}) })) };
  }

  async function googleCalendars(connection) {
    try { return await google.calendars(await accessToken(context, connection)); }
    catch (error) { fail(error instanceof GoogleError ? `Google Calendar: ${error.message}` : error.message); }
  }

  async function listGoogleCalendars(user, args) {
    const data = await load(user);
    const connection = account(data, args.account);
    const merged = new Map(data.sources.filter((source) => String(source.connectionId) === String(connection._id)).map((source) => [source.calendarId, String(source._id)]));
    return { account: connection.email, can_add_events: canWrite(connection.scope), calendars: (await googleCalendars(connection)).map((calendar) => ({ id: calendar.id, name: calendar.name, access: calendar.access,
      ...(calendar.primary ? { primary: true } : {}), ...(calendar.timeZone ? { time_zone: calendar.timeZone } : {}), merged_as: merged.get(calendar.id) || null })) };
  }

  async function createEvent(user, args) {
    const data = await load(user);
    const connection = account(data, args.account, { writing: true });
    const title = String(args.title ?? "").replace(/\s+/g, " ").trim().slice(0, 300);
    if (!title) fail("give the event a title");
    const calendars = await googleCalendars(connection);
    const wanted = String(args.calendar ?? "").trim();
    const calendar = wanted && wanted !== "primary" ? calendars.find((item) => item.id === wanted) : calendars.find((item) => item.primary) || calendars.find((item) => item.id === connection.email);
    if (!calendar) fail(`${connection.email} has no calendar "${wanted}": list_google_calendars lists them`);
    if (calendar.access !== "owner") fail(`${calendar.name} is not owned by ${connection.email}: ubercal adds events only to calendars the account owns`);
    const zone = args.time_zone ? zoneOf(args, data) : (isZone(calendar.timeZone) ? calendar.timeZone : zoneOf(args, data));
    const start = parseWhen(args.start, zone, "start"), end = parseWhen(args.end, zone, "end");
    if (Boolean(start.date) !== Boolean(end.date)) fail("start and end are both dates (an all-day event) or both times");
    if (!(end.ms > start.ms)) fail("end has to come after start");
    if (end.ms - start.ms > 31 * DAY) fail("an event lasts at most 31 days");
    const attendees = (Array.isArray(args.attendees) ? args.attendees : []).map((item) => String(item).trim());
    if (attendees.length > 50) fail("invite at most 50 people");
    const wrong = attendees.find((item) => !EMAIL.test(item));
    if (wrong) fail(`"${wrong.slice(0, 80)}" is not an email address`);
    const event = {
      summary: title,
      ...(args.description ? { description: String(args.description).slice(0, 8000) } : {}),
      ...(args.location ? { location: String(args.location).slice(0, 500) } : {}),
      start: start.date ? { date: start.date } : { dateTime: new Date(start.ms).toISOString(), timeZone: zone },
      end: end.date ? { date: end.date } : { dateTime: new Date(end.ms).toISOString(), timeZone: zone },
      ...(attendees.length ? { attendees: attendees.map((email) => ({ email })) } : {}),
      ...(args.meet ? { conferenceData: { createRequest: { requestId: `ubercal-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`, conferenceSolutionKey: { type: "hangoutsMeet" } } } } : {}),
    };
    let created;
    try { created = await google.insertEvent(await accessToken(context, connection), calendar.id, event, { meet: Boolean(args.meet), sendUpdates: args.notify === false ? "none" : "all" }); }
    catch (error) { fail(error instanceof GoogleError ? `Google Calendar did not add the event: ${error.message}` : error.message); }
    context.log?.("mcp event created", String(user._id), String(connection._id));
    const merged = data.sources.filter((source) => String(source.connectionId) === String(connection._id) && source.calendarId === calendar.id);
    if (merged.length) await Promise.all(merged.map((source) => syncSource(context, source))).then(() => rebuildFeeds(context, [user._id])).catch(() => {});
    return { created: true, id: created.id, calendar: calendar.name, account: connection.email, title, start: start.date || isoIn(start.ms, zone), end: end.date || isoIn(end.ms, zone),
      ...(created.htmlLink ? { link: created.htmlLink } : {}), ...(created.hangoutLink ? { meet: created.hangoutLink } : {}), ...(attendees.length ? { invited: attendees, emailed: args.notify !== false } : {}),
      in_ubercal: merged.length ? "read again: it is in the merged calendar" : "this calendar is not merged in ubercal" };
  }

  async function syncNow(user, args) {
    const data = await load(user);
    const chosen = args.calendar ? [pickOne(data.sources, args.calendar, (item) => sourceName(item, data.byConnection), "calendar")] : data.sources.filter((source) => source.enabled !== false);
    const due = chosen.filter((source) => !source.syncedAt || now() - source.syncedAt.getTime() >= 30000);
    if (due.length) {
      await Promise.race([Promise.all(due.map((source) => syncSource(context, source))), new Promise((resolve) => setTimeout(resolve, 25000).unref?.())]);
      await rebuildFeeds(context, [user._id]);
    }
    const fresh = await db.sources.find({ _id: { $in: chosen.map((source) => source._id) } }).toArray();
    return { read: due.length, skipped: chosen.length - due.length, calendars: fresh.map((source) => ({ id: String(source._id), name: sourceName(source, data.byConnection), status: source.status || "pending", ...(source.error ? { error: source.error } : {}), events: source.eventCount || 0, read_at: source.syncedAt || null })) };
  }

  const RUN = { get_overview: overview, list_events: listEvents, find_free_time: freeTime, list_bookings: bookings, list_google_calendars: listGoogleCalendars, create_event: createEvent, sync_now: syncNow };

  /** One JSON-RPC message from an authorised app; null for a notification. */
  async function handle(user, message) {
    const { id, method, params = {} } = message || {};
    const reply = (result) => ({ jsonrpc: "2.0", id, result });
    const error = (code, text) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message: text } });
    if (!message || message.jsonrpc !== "2.0" || typeof method !== "string") return error(-32600, "Invalid request");
    if (id === undefined || id === null) return null;
    if (method === "initialize") {
      const asked = String(params.protocolVersion || "");
      return reply({ protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0], capabilities: { tools: { listChanged: false } }, serverInfo: { name: "ubercal", title: "ubercal", version: VERSION }, instructions: INSTRUCTIONS });
    }
    if (method === "ping") return reply({});
    if (method === "tools/list") return reply({ tools: TOOLS });
    if (method === "tools/call") {
      const run = RUN[params.name];
      if (!run) return error(-32602, `Unknown tool ${params.name}`);
      const args = params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments) ? params.arguments : {};
      try {
        const result = await run(user, args);
        return reply({ content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result });
      } catch (problem) {
        if (problem instanceof ToolError) return reply({ content: [{ type: "text", text: problem.message }], isError: true });
        context.log?.("mcp tool failed", params.name, problem?.stack || problem);
        return reply({ content: [{ type: "text", text: "ubercal could not do this now: try again in a minute." }], isError: true });
      }
    }
    return error(-32601, `Method not found: ${method}`);
  }

  return { handle };
}
