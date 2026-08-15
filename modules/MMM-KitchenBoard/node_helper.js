/*
 * MMM-KitchenBoard -- node helper
 *
 * Fetches the two things the board needs that the calendar module cannot
 * provide: weather (OpenWeather One Call 3.0) and the commute (Mapbox
 * Directions).
 *
 * It also owns the on-disk cache for all three data sources, calendar included.
 * Events still arrive in the FRONTEND via CALENDAR_EVENTS -- the frontend cannot
 * write files, so it hands them back here to persist. See CACHE_DIR below.
 *
 * One Call is used rather than a stock weather module because the board needs
 * `hourly[]` -- that is the only place rain timing and per-hour amounts live.
 */
const NodeHelper = require("node_helper");
const Log = require("logger");
const fs = require("fs");
const os = require("os");
const path = require("path");

// Everything the board knows lived only in RAM until 2026-08-10, when the Pi
// spent two days off WiFi. The 4-hourly `pm2 restart MagicMirror` cron fired
// during the outage, so the calendar and weather were dropped from memory with
// no network to refetch them, and the screen sat blank until someone noticed.
//
// Cache is kept OUTSIDE the module directory: scripts/deploy.sh rsyncs
// modules/, so anything in there is fair game to be replaced on deploy.
const CACHE_DIR = path.join(os.homedir(), ".cache", "magic-mirror");

module.exports = NodeHelper.create({
  start () {
    this.timers = {};
    this.lastEventsSig = null;
  },

  socketNotificationReceived (notification, payload) {
    if (notification === "KB_CONFIG") {
      // A restart re-sends the config; do not stack timers on top of the old ones.
      this.stop();
      this.config = payload;
      // Answer from disk BEFORE the first network call, so a board that boots
      // offline shows the last known state within a second instead of nothing.
      this.replayCache();
      this.tick();
    } else if (notification === "KB_EVENTS") {
      this.cacheEvents(payload);
    }
  },

  cachePath (kind) {
    return path.join(CACHE_DIR, `kitchenboard-${kind}.json`);
  },

  // FNV-1a. Only used to decide whether a cache write can be skipped, so speed
  // matters and collisions are cheap -- but it has to notice a changed time,
  // which is what a naive arithmetic checksum did not.
  hash (str) {
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i += 1) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    return (h >>> 0).toString(36);
  },

  // Written via a temp file + rename so a power cut mid-write leaves the
  // previous good cache in place rather than a truncated one. Surviving power
  // cuts unattended is a standing rule for this Pi.
  writeCache (kind, data) {
    try {
      fs.mkdirSync(CACHE_DIR, { recursive: true });
      const tmp = `${this.cachePath(kind)}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ savedAt: Date.now(), data }));
      fs.renameSync(tmp, this.cachePath(kind));
    } catch (err) {
      Log.warn(`[MMM-KitchenBoard] could not cache ${kind}: ${err.message}`);
    }
  },

  readCache (kind) {
    try {
      const raw = fs.readFileSync(this.cachePath(kind), "utf8");
      const parsed = JSON.parse(raw);
      if (!parsed || !parsed.savedAt || parsed.data === undefined) return null;
      return parsed;
    } catch {
      return null;                       // absent or corrupt: just fetch fresh
    }
  },

  replayCache () {
    for (const [kind, note] of [["weather", "KB_WEATHER"],
                                ["commute", "KB_COMMUTE"],
                                ["events", "KB_EVENTS_CACHED"]]) {
      const hit = this.readCache(kind);
      if (!hit) continue;
      const mins = Math.round((Date.now() - hit.savedAt) / 60000);
      if (kind === "events") {
        const cals = Object.entries(hit.data.calendars || {});
        Log.log(`[MMM-KitchenBoard] replaying cached events: `
          + cals.map(([n, s]) => `${n} ${s.events.length}`).join(", ") || "none");
        // Per-calendar, each with its own age, so the frontend can fall back one
        // feed at a time rather than all-or-nothing.
        this.sendSocketNotification(note, { calendars: hit.data.calendars || {} });
        continue;
      }
      Log.log(`[MMM-KitchenBoard] replaying cached ${kind} from ${mins}m ago`);
      // asOf travels with the payload so the frontend can label it. Never sent
      // as if it were current -- stale data masquerading as live is worse than
      // a blank panel, because nobody double-checks it.
      this.sendSocketNotification(note, { ...hit.data, asOf: hit.savedAt });
    }
  },

  // Cached PER CALENDAR, not as one blob.
  //
  // CALENDAR_EVENTS is a single combined list, so when one feed of four fails its
  // events simply are not in it. Caching the combined list means the three that
  // worked overwrite the one that did not, and it is gone. Verified the hard way
  // on 2026-08-10: with Google unreachable but the St. Anne's host still up, the
  // broadcast held 37 St. Anne's events, and a 324-event cache was replaced by
  // them -- 49KB to 6KB, Family and both Riverside Charter feeds destroyed. That is
  // worse than the blank screen this was written to prevent, because it deletes
  // good data.
  //
  // So a calendar present in the payload replaces only its own slice, and one
  // absent from it keeps what it had, with its own timestamp.
  cacheEvents (events) {
    if (!Array.isArray(events) || !events.length) return;
    const now = Date.now();
    const incoming = new Map();
    for (const e of events) {
      const name = e.calendarName || "?";
      if (!incoming.has(name)) incoming.set(name, []);
      // Only the six fields the board reads, which keeps this small and avoids
      // persisting anything it has no use for.
      incoming.get(name).push({
        title: e.title,
        startDate: String(e.startDate),
        endDate: String(e.endDate),
        fullDayEvent: !!e.fullDayEvent,
        calendarName: name,
        color: e.color
      });
    }

    const prev = (this.readCache("events") || {}).data || {};
    const calendars = { ...(prev.calendars || {}) };
    for (const [name, slice] of incoming) {
      calendars[name] = { savedAt: now, events: slice };
    }

    // Drop slices nothing has refreshed in a fortnight -- a calendar removed from
    // config.js should not haunt the board forever.
    for (const [name, slice] of Object.entries(calendars)) {
      if (now - (slice.savedAt || 0) > 14 * 86400000) delete calendars[name];
    }

    // Skip unchanged writes: the calendar module rebroadcasts on every feed
    // fetch and this is an SD card.
    //
    // The hash must be sensitive to a RESCHEDULE, not just a count. An earlier
    // version summed `startDate % 100000`, which is 0 for every hour-aligned
    // timestamp in ms -- so moving an event from 2pm to 3pm produced an identical
    // signature, the cache was never rewritten, and the next offline restart
    // would have shown the old time with total confidence.
    const sig = Object.entries(calendars)
      .map(([n, s]) => `${n}:${s.events.length}:${this.hash(s.events
        .map((e) => `${e.title}|${e.startDate}|${e.endDate}|${e.fullDayEvent}`)
        .join("\n"))}`)
      .sort().join("|");
    if (sig === this.lastEventsSig) return;
    this.lastEventsSig = sig;
    this.writeCache("events", { calendars });
  },

  stop () {
    for (const t of Object.values(this.timers)) clearInterval(t);
    this.timers = {};
  },

  tick () {
    const every = Math.max(60000, this.config.updateInterval || 600000);
    this.fetchWeather();
    this.fetchCommute();
    this.timers.weather = setInterval(() => this.fetchWeather(), every);
    // Traffic moves faster than weather and is only interesting in the morning,
    // but a flat shorter interval is simpler and the endpoint is cheap.
    this.timers.commute = setInterval(() => this.fetchCommute(), Math.max(60000, Math.round(every / 2)));
  },

  async fetchJson (url, label) {
    const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error(`${label} HTTP ${res.status}`);
    return res.json();
  },

  async fetchWeather () {
    const c = this.config;
    if (!c.owmKey) return;
    const url = `https://api.openweathermap.org/data/3.0/onecall?lat=${c.lat}&lon=${c.lon}`
      + `&units=${c.units || "imperial"}&exclude=minutely,alerts&appid=${c.owmKey}`;
    try {
      const d = await this.fetchJson(url, "onecall");
      const payload = {
        current: d.current,
        hourly: (d.hourly || []).slice(0, 48),
        daily: (d.daily || []).slice(0, 8),
        tzOffset: d.timezone_offset
      };
      this.writeCache("weather", payload);
      // asOf omitted: absent means live, which is the only state the board
      // renders without a "saved data" stamp.
      this.sendSocketNotification("KB_WEATHER", payload);
    } catch (err) {
      Log.error(`[MMM-KitchenBoard] weather fetch failed: ${err.message}`);
      this.sendSocketNotification("KB_ERROR", { what: "weather", message: err.message });
    }
  },

  async fetchCommute () {
    const m = this.config.mapbox;
    if (!m || !m.token) return;
    const url = `https://api.mapbox.com/directions/v5/mapbox/${m.profile || "driving-traffic"}/`
      + `${m.origin};${m.destination}?overview=false&steps=false&access_token=${m.token}`;
    try {
      const d = await this.fetchJson(url, "mapbox");
      const route = (d.routes || [])[0];
      if (!route) throw new Error("no route in response");
      const payload = {
        minutes: Math.round(route.duration / 60),
        // duration_typical lets the frontend say "slower than usual" without
        // keeping its own history. Absent on some profiles.
        typical: route.duration_typical ? Math.round(route.duration_typical / 60) : null,
        label: m.label || "",
        via: m.via || ""
      };
      this.writeCache("commute", payload);
      this.sendSocketNotification("KB_COMMUTE", payload);
    } catch (err) {
      Log.error(`[MMM-KitchenBoard] commute fetch failed: ${err.message}`);
      this.sendSocketNotification("KB_ERROR", { what: "commute", message: err.message });
    }
  }
});
