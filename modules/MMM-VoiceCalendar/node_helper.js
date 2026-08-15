/*
 * MMM-VoiceCalendar -- node helper
 *
 * Supervises voice_listener.py and bridges its stdout to the frontend.
 *
 * The Python side owns the entire pipeline (mic, whisper, LLM, Google) because
 * every one of those dependencies already works in the Pi's venv and none has a
 * usable Node equivalent. This file does three things only: spawn it, forward
 * its JSON lines, and restart it if it dies.
 */
const NodeHelper = require("node_helper");
const Log = require("logger");
const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

// Backoff so a permanently-broken listener (bad key, missing mic) does not
// spin. Caps out rather than giving up entirely -- a mic can be replugged.
const RESTART_DELAYS_MS = [2000, 5000, 15000, 30000, 60000];

module.exports = NodeHelper.create({
  start () {
    this.proc = null;
    this.restarts = 0;
    this.stopping = false;
    this.buffer = "";
    Log.log("[MMM-VoiceCalendar] helper loaded");
  },

  socketNotificationReceived (notification, payload) {
    if (notification !== "VOICE_START") return;
    this.config = payload;

    // The frontend fires this on every page load, including reloads long after
    // the listener started. "listening" is emitted once at startup, so a
    // reloaded browser would otherwise sit on "starting" forever with no way to
    // learn the mic is live. Re-announce instead.
    //
    // Deliberately does NOT replay the last raw event: a stale "pending" would
    // put a card back on screen for an event whose confirm window has expired,
    // inviting a "yes" that writes something the user never re-approved.
    if (this.proc) {
      this.sendSocketNotification("VOICE_EVENT",
        { type: "listening", wake: this.config.wakePhrase, resumed: true });
      return;
    }
    this.launch();
  },

  configPath () {
    return path.join(os.tmpdir(), "mmm-voicecalendar-config.json");
  },

  // Everything the Python side needs, derived from config.js so there is one
  // source of truth. Written to a file rather than argv so keys/paths never
  // show up in `ps`.
  writeConfig () {
    const c = this.config;
    const out = {
      micDevice: c.micDevice,
      whisperModel: c.whisperModel,
      wakePhrase: c.wakePhrase,
      wakeThreshold: c.wakeThreshold,
      confirmSeconds: c.confirmSeconds,
      calendarId: c.calendarId,
      gcalKeyFile: c.gcalKeyFile,
      llmKeyFile: c.llmKeyFile,
      llmEnvFile: c.llmEnvFile,
      llmBaseUrl: c.llmBaseUrl,
      llmModel: c.llmModel,
      llmApi: c.llmApi,
      people: c.people,
      defaultPerson: c.defaultPerson,
      timeZone: c.timeZone,
      dryRun: !!c.dryRun,
      logTranscripts: !!c.logTranscripts
    };
    const p = this.configPath();
    fs.writeFileSync(p, JSON.stringify(out, null, 2), { mode: 0o600 });
    return p;
  },

  launch () {
    if (this.proc || this.stopping) return;

    const script = path.join(__dirname, "voice_listener.py");
    for (const f of [this.config.pythonBin, script, this.config.gcalKeyFile,
                     this.config.llmKeyFile]) {
      if (f && !fs.existsSync(f)) {
        const msg = `missing required path: ${f}`;
        Log.error(`[MMM-VoiceCalendar] ${msg}`);
        this.sendSocketNotification("VOICE_EVENT",
          { type: "error", stage: "startup", message: msg });
        return;                       // unrecoverable, do not spin on it
      }
    }

    let cfgPath;
    try {
      cfgPath = this.writeConfig();
    } catch (err) {
      Log.error(`[MMM-VoiceCalendar] cannot write config: ${err.message}`);
      this.sendSocketNotification("VOICE_EVENT",
        { type: "error", stage: "startup", message: err.message });
      return;
    }

    Log.log(`[MMM-VoiceCalendar] starting listener (${this.config.pythonBin})`);
    this.proc = spawn(this.config.pythonBin, [script, "--config", cfgPath],
      { stdio: ["ignore", "pipe", "pipe"] });

    this.proc.stdout.on("data", (chunk) => this.onStdout(chunk));

    this.proc.stderr.on("data", (chunk) => {
      // The listener's own diagnostics, plus onnxruntime's harmless
      // "failed to detect GPU" noise on a headless Pi.
      String(chunk).split("\n").forEach((line) => {
        if (line.trim() && !line.includes("onnxruntime")) {
          Log.log(`[MMM-VoiceCalendar] ${line.trim()}`);
        }
      });
    });

    this.proc.on("exit", (code, signal) => {
      this.proc = null;
      if (this.stopping) return;
      const delay = RESTART_DELAYS_MS[
        Math.min(this.restarts, RESTART_DELAYS_MS.length - 1)];
      this.restarts += 1;
      Log.warn(`[MMM-VoiceCalendar] listener exited (code=${code} signal=${signal}); `
             + `restart #${this.restarts} in ${delay}ms`);
      this.sendSocketNotification("VOICE_EVENT",
        { type: "error", stage: "listener", message: `exited (${code ?? signal})` });
      setTimeout(() => this.launch(), delay);
    });

    this.proc.on("error", (err) => {
      Log.error(`[MMM-VoiceCalendar] spawn failed: ${err.message}`);
    });
  },

  // stdout is newline-delimited JSON, but a chunk can split a line in half.
  onStdout (chunk) {
    this.buffer += String(chunk);
    const lines = this.buffer.split("\n");
    this.buffer = lines.pop();          // keep the partial line for next chunk
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let evt;
      try {
        evt = JSON.parse(trimmed);
      } catch {
        Log.log(`[MMM-VoiceCalendar] non-JSON stdout: ${trimmed.slice(0, 160)}`);
        continue;
      }
      // Reaching "listening" means the whole stack came up; reset backoff.
      if (evt.type === "listening") this.restarts = 0;
      this.sendSocketNotification("VOICE_EVENT", evt);
    }
  },

  stop () {
    this.stopping = true;
    if (this.proc) this.proc.kill("SIGTERM");
  }
});
