/* Exercise the helper's cache layer for real: write, read back, atomicity,
   the unchanged-write skip, and corrupt-file tolerance. */
const os = require("os");
const fs = require("fs");
const path = require("path");
const Module = require("module");

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "kb-cache-"));
os.homedir = () => HOME;                      // redirect CACHE_DIR into a sandbox

const sent = [];
const logs = [];
const orig = Module._load;
Module._load = function (req, parent, isMain) {
  if (req === "node_helper") {
    return { create: (o) => o };
  }
  if (req === "logger") {
    return { log: (m) => logs.push(m), warn: (m) => logs.push(m), error: (m) => logs.push(m) };
  }
  return orig(req, parent, isMain);
};

const helper = require(require("path").join(__dirname, "..", "modules", "MMM-KitchenBoard", "node_helper.js"));
helper.sendSocketNotification = (n, p) => sent.push([n, p]);
helper.start();

const CACHE = path.join(HOME, ".cache", "magic-mirror");
let fail = 0;
const ok = (cond, label) => { console.log(`  ${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) fail++; };

console.log("1. events cache round-trip");
const events = [
  { title: "Uniform pickup", startDate: 1786388400000, endDate: 1786392000000,
    fullDayEvent: false, calendarName: "Family", color: "#c3e04f", extraJunk: "x".repeat(500) },
  { title: "Sam · no school", startDate: 1786348800000, endDate: 1786435200000,
    fullDayEvent: true, calendarName: "St. Anne's", color: "#ff9e64" }
];
helper.cacheEvents(events);
const file = path.join(CACHE, "kitchenboard-events.json");
ok(fs.existsSync(file), "cache file written");
const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
const cals = parsed.data.calendars;
ok(Object.keys(cals).sort().join(",") === "Family,St. Anne's", "grouped per calendar");
ok(cals.Family.events.length === 1 && cals["St. Anne's"].events.length === 1,
   "both events stored under their own calendar");
ok(!("extraJunk" in cals.Family.events[0]), "unused fields stripped");
ok(typeof cals.Family.events[0].startDate === "string", "dates normalised to string");
ok(cals.Family.savedAt > 0, "per-calendar savedAt stamped");

console.log("2. unchanged write is skipped (SD wear)");
const mtime1 = fs.statSync(file).mtimeMs;
helper.cacheEvents(events);
ok(fs.statSync(file).mtimeMs === mtime1, "second identical save did not rewrite");
// Must be a real CONTENT change. Re-sending a subset whose slices are identical
// is correctly a no-op under per-calendar caching -- only the calendars present
// are touched, and they did not change.
const moved = JSON.parse(JSON.stringify(events));
moved[0].startDate = events[0].startDate + 3600000;
helper.cacheEvents(moved);
ok(fs.statSync(file).mtimeMs !== mtime1, "a changed set DID rewrite");

console.log("3. empty broadcast never clobbers the cache");
helper.cacheEvents([]);
ok(Object.keys(JSON.parse(fs.readFileSync(file, "utf8")).data.calendars).length >= 1,
   "empty array ignored, previous cache intact");

console.log("4. no temp files left behind");
ok(!fs.readdirSync(CACHE).some((f) => f.endsWith(".tmp")), "no .tmp residue");

console.log("4b. REGRESSION: a partial broadcast must not erase other calendars");
// The 2026-08-10 failure: Google unreachable, St. Anne's host up, so the
// broadcast contained ONLY St. Anne's and wiped a 324-event cache down to 37.
helper.cacheEvents(events);                       // both calendars cached
const onlyStAnnes = [events[1]];                  // one feed survives an outage
helper.cacheEvents(onlyStAnnes);
const after = JSON.parse(fs.readFileSync(file, "utf8")).data.calendars;
ok("Family" in after, "the failing calendar's slice SURVIVED");
ok(after.Family.events[0].title === "Uniform pickup", "its events are intact");
ok(after["St. Anne's"].events.length === 1, "the succeeding calendar updated");
ok(after.Family.savedAt < after["St. Anne's"].savedAt
   || after.Family.savedAt === after["St. Anne's"].savedAt,
   "the stale slice keeps its older timestamp");

console.log("4c. a calendar gone for a fortnight is dropped");
const old = JSON.parse(fs.readFileSync(file, "utf8"));
old.data.calendars.Retired = { savedAt: Date.now() - 15 * 86400000, events: [] };
fs.writeFileSync(file, JSON.stringify(old));
helper.lastEventsSig = null;
helper.cacheEvents(onlyStAnnes);
ok(!("Retired" in JSON.parse(fs.readFileSync(file, "utf8")).data.calendars),
   "slice older than 14 days pruned");

console.log("5. replay on boot");
helper.writeCache("weather", { current: { temp: 91 }, hourly: [], daily: [] });
sent.length = 0;
helper.config = { updateInterval: 600000 };
helper.replayCache();
const notes = sent.map(([n]) => n);
ok(notes.includes("KB_EVENTS_CACHED"), "events replayed");
const evp = sent.find(([n]) => n === "KB_EVENTS_CACHED")[1];
ok(evp.calendars && Object.keys(evp.calendars).length >= 1,
   "replayed events arrive grouped per calendar");
ok(notes.includes("KB_WEATHER"), "weather replayed");
const wx = sent.find(([n]) => n === "KB_WEATHER")[1];
ok(typeof wx.asOf === "number", "replayed weather carries asOf (labels as stale)");
ok(wx.current.temp === 91, "replayed payload intact");

console.log("6. corrupt cache is survivable");
fs.writeFileSync(path.join(CACHE, "kitchenboard-commute.json"), "{not json");
ok(helper.readCache("commute") === null, "corrupt file reads as null, no throw");
sent.length = 0;
helper.replayCache();
ok(!sent.some(([n]) => n === "KB_COMMUTE"), "corrupt source simply not replayed");

console.log("7. a truncated write cannot replace a good cache");
const good = fs.readFileSync(file, "utf8");
try { helper.writeCache("events", { events: [{ get title () { throw new Error("boom"); } }] }); } catch {}
ok(fs.readFileSync(file, "utf8") === good, "failed serialise left the good file untouched");

fs.rmSync(HOME, { recursive: true, force: true });
console.log(fail ? `\n${fail} FAILURE(S)` : "\nall cache tests passed");
process.exit(fail ? 1 : 0);
