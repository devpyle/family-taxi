/* Frontend cache behaviour, against the real module source.
   Centrepiece is the 2026-08-10 failure: ONE feed of several reachable. */
const fs = require("fs");
const path = require("path");

let mod = null;
global.Module = { register: (name, o) => { mod = o; } };
global.Log = { log(){}, warn(){}, error(){} };

const mkEl = (tag) => ({
  tagName: tag, className: "", _text: "", children: [],
  style: { setProperty(){} },
  set textContent (v) { this._text = String(v); },
  get textContent () { return this._text; },
  appendChild (c) { this.children.push(c); return c; },
  setAttribute(){}, querySelector: () => null,
  getBoundingClientRect: () => ({ height: 0, width: 0 })
});
global.document = { createElement: mkEl, createElementNS: (ns, t) => mkEl(t) };
global.requestAnimationFrame = () => {};

eval(fs.readFileSync(path.join(__dirname, "..", "modules",
  "MMM-KitchenBoard", "MMM-KitchenBoard.js"), "utf8"));

const flat = (n) => (n ? [n._text, ...n.children.flatMap(flat)].filter(Boolean) : []);
let fail = 0;
const ok = (c, l) => { console.log(`  ${c ? "PASS" : "FAIL"}  ${l}`); if (!c) fail++; };

const DAY = 86400000;
const soon = Date.now() + 3600000;
const ev = (title, cal) => ({ title, startDate: String(soon), endDate: String(soon + 3600000),
  fullDayEvent: false, calendarName: cal, color: "#fff" });

const board = Object.create(mod);
Object.assign(board, { config: { ...mod.defaults, people: [], weeks: 4 } });
board.sendSocketNotification = () => {};
board.updateDom = () => {};
board.start();

const twoDaysAgo = Date.now() - 2 * DAY;
const cachedPayload = { calendars: {
  Family:          { savedAt: twoDaysAgo, events: [ev("Uniform pickup", "Family")] },
  "Riverside Charter": { savedAt: twoDaysAgo, events: [ev("Teacher Workday", "Riverside Charter")] },
  "St. Anne's":   { savedAt: twoDaysAgo, events: [ev("Mass", "St. Anne's")] }
} };

console.log("1. boots offline: every calendar restored from disk");
board.socketNotificationReceived("KB_EVENTS_CACHED", cachedPayload);
ok(board.activeEvents().length === 3, "all three calendars active");
ok(board.staleCalendars().length === 3, "all three reported stale");

console.log("2. fully offline: empty broadcast must not blank anything");
board.notificationReceived("CALENDAR_EVENTS", []);
ok(board.activeEvents().length === 3, "still showing all three");

console.log("3. REGRESSION: only St. Anne's reachable (the real failure)");
board.notificationReceived("CALENDAR_EVENTS", [ev("Mass", "St. Anne's"), ev("Uniform sale", "St. Anne's")]);
const titles = board.activeEvents().map((e) => e.title).sort();
ok(board.activeEvents().length === 4, "live St. Anne's + cached Family + cached Riverside");
ok(titles.includes("Uniform pickup"), "Family survived a partial broadcast");
ok(titles.includes("Teacher Workday"), "Riverside Charter survived too");
ok(titles.includes("Uniform sale"), "the live feed's new event is present");
const stale = board.staleCalendars().map((c) => c.name).sort();
ok(stale.join(",") === "Family,Riverside Charter", "only the DOWN feeds are flagged stale");
ok(!stale.includes("St. Anne's"), "the live feed is not flagged");

console.log("4. saved-data bar names the specific feeds");
board.errors = { weather: "fetch failed" };
board.weatherAsOf = Date.now() - 30 * 60000;
const txt = flat(board.buildStaleBar()).join(" | ");
ok(/Family/.test(txt) && /Riverside Charter/.test(txt), "names the stale calendars");
ok(!/St\. Anne's/.test(txt), "does not accuse the working feed");
ok(/no network/.test(txt), "names the likely cause");
console.log(`      -> ${txt}`);

console.log("5. everything back: bar disappears");
board.notificationReceived("CALENDAR_EVENTS",
  ["Family", "Riverside Charter", "St. Anne's"].map((c) => ev("x", c)));
ok(board.staleCalendars().length === 0, "nothing stale once all feeds report");
board.errors = {}; board.weatherAsOf = null; board.commuteAsOf = null;
ok(board.buildStaleBar() === null, "bar gone");

console.log("6. long outage shows a day+time, not thousands of minutes");
board.events = [];
board.socketNotificationReceived("KB_EVENTS_CACHED", cachedPayload);
const long = flat(board.buildStaleBar()).join(" | ");
ok(!/\d{3,}m ago/.test(long), "no '2880m ago'");
console.log(`      -> ${long}`);

console.log(fail ? `\n${fail} FAILURE(S)` : "\nall frontend cache tests passed");
process.exit(fail ? 1 : 0);
