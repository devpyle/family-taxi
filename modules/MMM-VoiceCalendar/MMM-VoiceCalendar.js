/* global Module, Log */

/*
 * MMM-VoiceCalendar -- frontend
 *
 * Renders voice state as an overlay on the kitchen board. All the work happens
 * in voice_listener.py; this file only draws what it reports.
 *
 * Nothing is ever written to the calendar without a spoken "yes". The pending
 * card is the confirmation surface, and it is deliberately loud: a wrong event
 * quietly appearing on the family calendar is the failure mode that would make
 * everyone stop trusting the board.
 */
Module.register("MMM-VoiceCalendar", {
  defaults: {
    pythonBin: "/home/pi/whisper-venv/bin/python",
    micDevice: "plughw:2,0",
    whisperModel: "tiny.en",
    wakePhrase: "hey calendar",
    wakeThreshold: 0.72,
    confirmSeconds: 25,
    calendarId: "",
    gcalKeyFile: "",
    // The parsing LLM: local Ollama by default (no key needed). llmApi is the
    // WIRE FORMAT, not the vendor -- "openai" fits Ollama/LM Studio/OpenAI/
    // Groq/Together/vLLM, "anthropic" fits Anthropic and its gateways.
    llmBaseUrl: "http://localhost:11434/v1",
    llmModel: "llama3.2",
    llmApi: "openai",
    llmKeyFile: "",
    llmEnvFile: "",
    people: [],
    defaultPerson: "family",
    dryRun: false,
    // Log every transcript, not just ones addressed to the board. Off: the
    // energy gate trips on any speech in the room, so this would write the
    // family's private conversation into pm2's logfile. Debugging only.
    logTranscripts: false,
    // How long a terminal message (written / discarded / error) stays up.
    flashSeconds: 6,
    // Show a small dot when idle so it is obvious the mic is live. Off by
    // default: an always-on indicator on a kitchen wall is visual noise.
    showIdleIndicator: false
  },

  getStyles () {
    return [this.file("MMM-VoiceCalendar.css")];
  },

  start () {
    this.state = { type: "starting" };
    this.expiresAt = 0;
    this.flashUntil = 0;
    this.tick = null;
    this.sendSocketNotification("VOICE_START", this.config);
  },

  socketNotificationReceived (notification, payload) {
    if (notification !== "VOICE_EVENT") return;
    Log.log(`[MMM-VoiceCalendar] ${payload.type}`);
    this.state = payload;

    if (payload.type === "pending") {
      this.expiresAt = Date.now() + (payload.expires_in || this.config.confirmSeconds) * 1000;
      this.startTicking();
    } else {
      this.expiresAt = 0;
    }

    if (["written", "discarded", "error"].includes(payload.type)) {
      this.flashUntil = Date.now() + this.config.flashSeconds * 1000;
      this.startTicking();
    }

    // "Listening…" reverts on its own if the listener dies mid-window. Python
    // emits `listening` when the command window lapses and normally wins the
    // race; the +2s is only so it gets the chance to.
    if (payload.type === "prompt") {
      this.flashUntil = Date.now()
        + ((payload.expires_in || 10) + 2) * 1000;
      this.startTicking();
    }

    this.updateDom(0);
  },

  // One shared 1s timer, only while something is counting down.
  startTicking () {
    if (this.tick) return;
    this.tick = setInterval(() => {
      const now = Date.now();
      // Python owns the real confirm window and emits "discarded" when it
      // lapses. Give that a few seconds to arrive, then clear the card
      // ourselves -- otherwise a dead listener leaves it on screen at 0s,
      // still inviting a "yes" that nothing is listening for.
      const pendingDone = this.expiresAt && now > this.expiresAt + 3000;
      const flashDone = this.flashUntil && now > this.flashUntil;
      if (pendingDone) {
        this.expiresAt = 0;
        if (this.state.type === "pending") {
          this.state = { type: "discarded", reason: "timeout", localOnly: true };
          this.flashUntil = now + this.config.flashSeconds * 1000;
        }
      }
      if (flashDone) {
        this.flashUntil = 0;
        this.state = { type: "listening" };
      }
      if (!this.expiresAt && !this.flashUntil) {
        clearInterval(this.tick);
        this.tick = null;
      }
      this.updateDom(0);
    }, 1000);
  },

  el (tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = String(text);
    return n;
  },

  // Render the event the way the calendar will actually store it, not the way
  // the model described it -- so what you confirm is what gets written.
  describe (body) {
    if (!body || !body.start) return { when: "", allDay: false };
    if (body.start.date) {
      const d = new Date(`${body.start.date}T12:00:00`);
      return {
        allDay: true,
        when: d.toLocaleDateString(undefined,
          { weekday: "long", month: "long", day: "numeric" })
      };
    }
    const d = new Date(body.start.dateTime);
    return {
      allDay: false,
      when: d.toLocaleDateString(undefined,
        { weekday: "long", month: "long", day: "numeric" })
        + " at "
        + d.toLocaleTimeString(undefined,
          { hour: "numeric", minute: "2-digit" }).toLowerCase()
    };
  },

  getDom () {
    const wrap = this.el("div", "vc");
    const s = this.state || {};

    switch (s.type) {
      case "pending": {
        const secs = Math.max(0, Math.ceil((this.expiresAt - Date.now()) / 1000));
        const info = this.describe(s.body);
        const card = this.el("div", "vc-card");

        card.appendChild(this.el("div", "vc-eyebrow", "Add this to the calendar?"));
        card.appendChild(this.el("div", "vc-title",
          (s.body && s.body.summary) || (s.event && s.event.title) || "Event"));
        card.appendChild(this.el("div", "vc-when",
          info.when + (info.allDay ? " · all day" : "")));

        if (s.event && s.event.ambiguous && s.event.ambiguity_reason) {
          const warn = this.el("div", "vc-warn");
          warn.appendChild(this.el("span", "vc-warn-tag", "check"));
          warn.appendChild(this.el("span", null, s.event.ambiguity_reason));
          card.appendChild(warn);
        }

        const ask = this.el("div", "vc-ask");
        ask.appendChild(this.el("b", null, "“yes”"));
        ask.appendChild(this.el("span", null, " to save, "));
        ask.appendChild(this.el("b", null, "“no”"));
        ask.appendChild(this.el("span", null, " to discard"));
        card.appendChild(ask);

        const bar = this.el("div", "vc-bar");
        const fill = this.el("i");
        fill.style.width =
          `${100 * secs / (s.expires_in || this.config.confirmSeconds)}%`;
        bar.appendChild(fill);
        card.appendChild(bar);
        card.appendChild(this.el("div", "vc-count", `${secs}s`));

        if (s.heard) card.appendChild(this.el("div", "vc-heard", `heard: “${s.heard}”`));
        wrap.appendChild(card);
        break;
      }

      // The board heard "hey calendar" on its own and is waiting for the
      // command. This has to be visible or two-phase speech feels broken: you
      // say the wake phrase, nothing happens, so you give up.
      case "prompt": {
        const chip = this.el("div", "vc-chip vc-prompt");
        chip.appendChild(this.el("span", "vc-dot vc-dot-live"));
        chip.appendChild(this.el("span", null, s.message || "Listening…"));
        wrap.appendChild(chip);
        break;
      }

      case "parsing": {
        const chip = this.el("div", "vc-chip");
        chip.appendChild(this.el("span", "vc-dot vc-dot-live"));
        chip.appendChild(this.el("span", null, `“${s.text}”`));
        wrap.appendChild(chip);
        break;
      }

      case "writing": {
        const chip = this.el("div", "vc-chip");
        chip.appendChild(this.el("span", "vc-dot vc-dot-live"));
        chip.appendChild(this.el("span", null, "Saving…"));
        wrap.appendChild(chip);
        break;
      }

      case "written": {
        const chip = this.el("div", "vc-chip vc-ok");
        chip.appendChild(this.el("span", "vc-dot"));
        // Name the day, not just the event. A busy cell collapses new events
        // into "+2 more", so "Added — Uniform pickup" on its own leaves you
        // scanning the grid for something that is deliberately hidden.
        const when = this.describe(s.result && s.result.body).when;
        chip.appendChild(this.el("span", null,
          `Added — ${(s.result && s.result.summary) || "event"}`
          + (when ? ` · ${when}` : "")));
        wrap.appendChild(chip);
        break;
      }

      case "discarded": {
        const chip = this.el("div", "vc-chip vc-muted");
        chip.appendChild(this.el("span", "vc-dot"));
        chip.appendChild(this.el("span", null,
          s.reason === "timeout" ? "Timed out — nothing saved"
                                 : "Discarded — nothing saved"));
        wrap.appendChild(chip);
        break;
      }

      case "error": {
        const chip = this.el("div", "vc-chip vc-err");
        chip.appendChild(this.el("span", "vc-dot"));
        chip.appendChild(this.el("span", null, `Voice ${s.stage}: ${s.message}`));
        wrap.appendChild(chip);
        break;
      }

      case "listening":
      default:
        if (this.config.showIdleIndicator) {
          const chip = this.el("div", "vc-chip vc-idle");
          chip.appendChild(this.el("span", "vc-dot"));
          chip.appendChild(this.el("span", null, `“${this.config.wakePhrase}”`));
          wrap.appendChild(chip);
        }
        break;
    }
    return wrap;
  }
});
