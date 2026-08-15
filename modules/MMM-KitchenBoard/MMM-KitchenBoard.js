/* global Module, Log */

/*
 * MMM-KitchenBoard
 *
 * One module that owns the whole 1920x1080 kitchen screen: a left rail
 * (clock / weather / rain / commute) and three stacked bands (today, school,
 * a rolling five-week grid).
 *
 * It replaces clock + MMM-OneCallWeather + MMM-Traffic + MMM-MonthlyCalendar.
 * The stock `calendar` module stays in config.js, headless (no `position`),
 * purely to fetch feeds and broadcast CALENDAR_EVENTS -- that is where every
 * event here comes from, already filtered by the excludedEvents rules.
 *
 * Design notes that are easy to undo by accident:
 *  - Colour identifies WHOSE calendar an event is, and nothing else. Weather
 *    is deliberately monochrome so it cannot be confused with a person.
 *  - The grid rolls forward from the current Sunday rather than showing a
 *    calendar month, because a month spends up to a third of its cells on days
 *    already gone.
 */
Module.register("MMM-KitchenBoard", {
  defaults: {
    lat: 0,
    lon: 0,
    owmKey: "",
    units: "imperial",
    mapbox: null,
    // calendarName (as it appears in config.js `calendars`) -> person
    people: [],
    familyCalendar: "Family",
    weeks: 5,
    updateInterval: 10 * 60 * 1000,
    // Titles on a SCHOOL calendar that mean "no school". Needed because only
    // the Riverside Charter feed is pre-filtered to closure days; St. Anne's
    // feed carries its whole year, so Early Release / Mass / Report Cards must
    // not be mistaken for a day off.
    noSchoolPattern: "no school|teacher planning|teacher workday|holiday|break",
    firstDayPattern: "first day",
    maxTodayTimed: 6,
    // Ceiling on rows in one grid cell. No longer the binding constraint --
    // week rows are now sized by demand, so this only stops a single pathological
    // day from eating the whole grid. See buildMonth.
    maxPerCell: 6
  },

  // Grid geometry, measured on the real panel at 1920x1080 (2026-08-08) and
  // expressed in multiples of a timed row so the arithmetic is in one unit:
  //
  //   .kb-weeks container   406px    -> 32.2 units of budget for the whole grid
  //   day number + padding   22.4px  -> 1.78  charged once per week row
  //   .kb-chip  (all-day)    16px    -> 1.27
  //   .kb-mini  (timed)      12.6px  -> 1.0
  //   .kb-more  ("+N more")  12.9px  -> 1.02
  //
  // Counting ROWS instead of height was the earlier mistake: it had to assume
  // every row was a 16px chip, which under-counted a cell full of 12.6px timed
  // lines by ~25% and hid events that would have fitted.
  //
  // Ratios rather than pixels so they survive the stage scaling, and analytical
  // rather than DOM-measured because measuring means render -> measure ->
  // re-render, which flashes on a wall display.
  GRID_U_HEADER: 1.78,
  GRID_U_CHIP: 1.27,
  GRID_U_MINI: 1.0,
  GRID_U_MORE: 1.02,
  // A timed row as a fraction of stage HEIGHT: 12.6px of a 720px stage. Stored
  // as a ratio, not pixels, because the stage scales -- the same board is 720px
  // tall in a dev browser and 1080px on the panel, and every one of the
  // measurements above scales with it. Dividing a measured height by a
  // 720-scale pixel constant would over-state capacity by 50% on the real Pi.
  GRID_MINI_PER_STAGE: 12.6 / 720,

  // The grid does NOT get a fixed share of the stage. The deck is a flex column,
  // so a busy Today band pushes the month grid down: measured 6 timed events
  // today growing that band 113 -> 226px and shrinking the weeks container
  // 406 -> 293px of a 720px stage. Capacity taken from the roomy case would
  // over-fill the cells exactly when the day is busiest, so it is measured --
  // floored at that worst case (293/720) until a real measurement lands.
  GRID_WEEKS_PER_STAGE_MIN: 0.40,

  // Weeks-container height as a fraction of the stage, measured after the last
  // render and used by the next. Deliberately never triggers a re-render: it
  // only feeds the fill budget, and one stale cycle just makes the grid render
  // slightly fewer or more rows than it could.
  weeksRatio: 0,

  gridUnitsTotal () {
    // The measured value WINS, even when it is below GRID_WEEKS_PER_STAGE_MIN.
    // Taking Math.max() of the two was backwards: a measurement smaller than the
    // floor is the one case that matters, because it means the grid really did
    // get less height than expected -- from a busy Today band, or the offline
    // banner below -- and floor-ing it back up over-states capacity and clips.
    // The constant is only a first-render default, before any measurement.
    const ratio = this.weeksRatio || this.GRID_WEEKS_PER_STAGE_MIN;
    return ratio / this.GRID_MINI_PER_STAGE;
  },

  getStyles () {
    return [this.file("MMM-KitchenBoard.css")];
  },

  start () {
    this.events = [];
    // Events restored from disk, kept separate from live ones so a live EMPTY
    // broadcast cannot wipe them -- which is exactly what an offline restart
    // produces, and what left the board blank for two days on 2026-08-10.
    this.cachedByCal = {};
    this.weather = null;
    this.commute = null;
    this.errors = {};
    this.lastMinute = null;

    this.noSchoolRe = new RegExp(this.config.noSchoolPattern, "i");
    this.firstDayRe = new RegExp(this.config.firstDayPattern, "i");

    this.sendSocketNotification("KB_CONFIG", this.config);

    // Re-render on the minute. Cheaper than it looks -- the board is ~200
    // nodes -- and it keeps the clock, the "done" dimming of past events and
    // the rolling grid all honest without separate timers.
    setInterval(() => {
      const m = new Date().getMinutes();
      if (m !== this.lastMinute) {
        this.lastMinute = m;
        this.updateDom();
      }
    }, 1000);
  },

  notificationReceived (notification, payload) {
    if (notification === "CALENDAR_EVENTS") {
      const live = Array.isArray(payload) ? payload : [];
      if (live.length) {
        this.events = live;
        this.sendSocketNotification("KB_EVENTS", live);
      }
      this.updateDom();
    }
  },

  // Effective event list, merged PER CALENDAR.
  //
  // CALENDAR_EVENTS is one combined list, so a feed that fails is not represented
  // in it at all -- it looks identical to a feed with nothing on it. Treating the
  // broadcast as authoritative therefore drops whole calendars whenever one feed
  // is down, which is what happened on 2026-08-10: Google unreachable, the
  // St. Anne's host up, and the board showed 37 St. Anne's events and nothing
  // else. So each calendar falls back to its own cached slice independently.
  activeEvents () {
    const liveNames = new Set(this.events.map((e) => e.calendarName));
    const merged = this.events.slice();
    for (const [name, slice] of Object.entries(this.cachedByCal)) {
      if (!liveNames.has(name)) merged.push(...slice.events);
    }
    return merged;
  },

  // Which calendars are being served from disk, and how old each is. Drives the
  // saved-data bar, so it can name the feed that is actually stale instead of
  // implying the whole calendar is.
  staleCalendars () {
    const liveNames = new Set(this.events.map((e) => e.calendarName));
    return Object.entries(this.cachedByCal)
      .filter(([name]) => !liveNames.has(name))
      .map(([name, slice]) => ({ name, asOf: slice.savedAt }));
  },

  socketNotificationReceived (notification, payload) {
    if (notification === "KB_WEATHER") {
      this.weather = payload;
      this.weatherAsOf = payload && payload.asOf ? payload.asOf : null;
      delete this.errors.weather;
      this.updateDom();
    } else if (notification === "KB_COMMUTE") {
      this.commute = payload;
      this.commuteAsOf = payload && payload.asOf ? payload.asOf : null;
      delete this.errors.commute;
      this.updateDom();
    } else if (notification === "KB_EVENTS_CACHED") {
      // Arrives before the first fetch on every boot. Per calendar, and only ever
      // a fallback: any feed whose live events land moments later stops using it.
      this.cachedByCal = (payload && payload.calendars) || {};
      const n = Object.values(this.cachedByCal)
        .reduce((a, s) => a + s.events.length, 0);
      Log.log(`[MMM-KitchenBoard] restored ${n} cached events across `
        + `${Object.keys(this.cachedByCal).length} calendars`);
      this.updateDom();
    } else if (notification === "KB_ERROR") {
      this.errors[payload.what] = payload.message;
      Log.warn(`[MMM-KitchenBoard] ${payload.what}: ${payload.message}`);
      this.updateDom();
    }
  },

  /* ---------------------------------------------------------------- utils */

  el (tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = String(text);
    return n;
  },

  startOfDay (d) {
    const x = new Date(d);
    x.setHours(0, 0, 0, 0);
    return x;
  },

  addDays (d, n) {
    const x = new Date(d);
    x.setDate(x.getDate() + n);
    return x;
  },

  dayKey (d) {
    const x = this.startOfDay(d);
    return `${x.getFullYear()}-${x.getMonth()}-${x.getDate()}`;
  },

  // startDate/endDate arrive as epoch-ms (sometimes as a Date or a numeric
  // string depending on MagicMirror version); Number() handles all three.
  evStart (ev) { return new Date(Number(ev.startDate)); },
  evEnd (ev) { return new Date(Number(ev.endDate)); },

  // Feeds disagree on how an all-day event ends. Google's ICS gives an
  // EXCLUSIVE end (start Aug 5 00:00, end Aug 6 00:00 -- exactly 24h), while
  // other entries in the same broadcast give an INCLUSIVE one (end Aug 5
  // 23:59:59). Taken literally, the exclusive form makes every one-day closure
  // also land on the following day: Riley showed "no school" on Sat Aug 8 from
  // Friday's event, and her closure set gained Aug 11, her actual first day.
  // Stepping back 1ms normalises both to the last instant really inside the
  // event. Harmless for timed events.
  evEndMs (ev) {
    return Number(ev.endDate) - 1;
  },

  overlapsDay (ev, day) {
    const s = this.startOfDay(day).getTime();
    const e = s + 86399999;
    return this.evStart(ev).getTime() <= e && this.evEndMs(ev) >= s;
  },

  eventsOn (day) {
    return this.activeEvents().filter((ev) => this.overlapsDay(ev, day));
  },

  personFor (ev) {
    return this.config.people.find((p) => p.calendar === ev.calendarName) || null;
  },

  isSchoolEvent (ev) {
    return !!this.personFor(ev);
  },

  isNoSchool (ev) {
    if (!ev.fullDayEvent || !this.isSchoolEvent(ev)) return false;
    if (this.firstDayRe.test(ev.title)) return false;
    return this.noSchoolRe.test(ev.title);
  },

  isFirstDay (ev) {
    return ev.fullDayEvent && this.isSchoolEvent(ev) && this.firstDayRe.test(ev.title);
  },

  // "Teacher Planning Day - No School" -> "no school"; keeps grid chips short.
  shortReason (ev) {
    return this.isFirstDay(ev) ? "first day" : "no school";
  },

  fmtTime (d) {
    let h = d.getHours();
    const m = d.getMinutes();
    const ap = h >= 12 ? "p" : "a";
    h = h % 12 || 12;
    return m ? `${h}:${String(m).padStart(2, "0")}${ap}` : `${h}${ap}`;
  },

  fmtClock (d) {
    let h = d.getHours();
    const ap = h >= 12 ? "PM" : "AM";
    h = h % 12 || 12;
    return { time: `${h}:${String(d.getMinutes()).padStart(2, "0")}`, ap };
  },

  fmtDayShort (d) {
    return d.toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" });
  },

  isWeekend (d) {
    const n = d.getDay();
    return n === 0 || n === 6;
  },

  // The feeds only list closures, never weekends, so walking forward for the
  // "next day not in the closure set" lands on Saturday. Skip weekends too.
  nextSchoolDay (offSet, from) {
    let d = this.addDays(this.startOfDay(from), 1);
    let guard = 0;
    while ((this.isWeekend(d) || offSet.has(d.getTime())) && guard < 60) {
      d = this.addDays(d, 1);
      guard += 1;
    }
    return d;
  },

  plural (n, word) {
    return `${n} ${word}${n === 1 ? "" : "s"}`;
  },

  daysUntil (d) {
    const a = this.startOfDay(new Date()).getTime();
    const b = this.startOfDay(d).getTime();
    return Math.round((b - a) / 86400000);
  },

  relDay (d) {
    const n = this.daysUntil(d);
    if (n === 0) return "today";
    if (n === 1) return "tomorrow";
    return this.fmtDayShort(d);
  },

  /* -------------------------------------------------------------- weather */

  // OpenWeather icon code -> sprite id. 13 (snow) and 50 (mist) fall back to
  // cloud rather than inventing a glyph that is not in the sprite.
  iconFor (code) {
    const n = String(code || "").slice(0, 2);
    if (n === "01") return "kb-sun";
    if (n === "02") return "kb-partly";
    if (n === "09" || n === "10") return "kb-rain";
    if (n === "11") return "kb-storm";
    return "kb-cloud";
  },

  svgIcon (id, cls) {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    if (cls) svg.setAttribute("class", cls);
    const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
    use.setAttribute("href", `#${id}`);
    svg.appendChild(use);
    return svg;
  },

  mmToIn (mm) { return mm / 25.4; },

  // Rain amounts come in mm even when temps are imperial, so convert whenever
  // units are imperial. Returns a display string, no unit suffix.
  rainAmount (mm) {
    if (this.config.units === "imperial") {
      const i = this.mmToIn(mm);
      return i < 0.01 ? "<0.01" : i.toFixed(2);
    }
    return mm.toFixed(1);
  },

  rainUnit () {
    return this.config.units === "imperial" ? "in" : "mm";
  },

  // Finds the next measurable rain. Hourly data only runs ~48h, so beyond that
  // we can only name a day, not a time -- the return value says which it is.
  nextRain () {
    const w = this.weather;
    if (!w) return null;
    const now = Date.now();

    const hours = (w.hourly || []).filter((h) => h.dt * 1000 >= now - 3600000);
    const firstIdx = hours.findIndex((h) => (h.rain && h.rain["1h"] > 0) || (h.snow && h.snow["1h"] > 0));
    if (firstIdx !== -1) {
      let total = 0;
      let i = firstIdx;
      // Sum the contiguous run so the amount matches the window we quote.
      while (i < hours.length) {
        const amt = (hours[i].rain?.["1h"] || 0) + (hours[i].snow?.["1h"] || 0);
        if (amt <= 0) break;
        total += amt;
        i += 1;
      }
      const start = new Date(hours[firstIdx].dt * 1000);
      const end = new Date(hours[i - 1].dt * 1000 + 3600000);
      return {
        precise: true,
        start,
        end,
        total,
        desc: hours[firstIdx].weather?.[0]?.description || ""
      };
    }

    const day = (w.daily || []).find((d) => (d.rain || 0) > 0 && d.dt * 1000 >= now - 43200000);
    if (day) {
      return {
        precise: false,
        start: new Date(day.dt * 1000),
        total: day.rain,
        desc: day.weather?.[0]?.description || ""
      };
    }
    return null;
  },

  /* --------------------------------------------------------------- render */

  getDom () {
    const wrap = this.el("div", "kb");
    // Kept so the grid can express its height as a fraction of the stage, which
    // is the only scale-invariant way to reason about it.
    this.stageEl = wrap;
    wrap.appendChild(this.buildSprite());

    if (!this.activeEvents().length && !this.weather) {
      wrap.appendChild(this.el("div", "kb-boot", "Waiting for calendar and weather..."));
      return wrap;
    }

    wrap.appendChild(this.buildRail());
    wrap.appendChild(this.buildDeck());
    return wrap;
  },

  buildSprite () {
    const NS = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(NS, "svg");
    svg.setAttribute("class", "kb-sprite");
    svg.setAttribute("aria-hidden", "true");
    const defs = document.createElementNS(NS, "defs");
    const paths = {
      "kb-sun": ['<circle cx="12" cy="12" r="4.2"/>',
        '<path d="M12 2.4v2.3M12 19.3v2.3M2.4 12h2.3M19.3 12h2.3M5.2 5.2l1.6 1.6M17.2 17.2l1.6 1.6M18.8 5.2l-1.6 1.6M6.8 17.2l-1.6 1.6"/>'],
      "kb-partly": ['<circle cx="8.6" cy="8.4" r="3.1"/>',
        '<path d="M8.6 2.6v1.6M2.8 8.4h1.6M4.3 4.1l1.2 1.2M12.9 4.1l-1.2 1.2"/>',
        '<path d="M10.4 19.6h7.8a3.3 3.3 0 0 0 .3-6.6 4.6 4.6 0 0 0-8.6-1.2 3.9 3.9 0 0 0 .5 7.8Z"/>'],
      "kb-cloud": ['<path d="M7.4 18.8h9.8a3.7 3.7 0 0 0 .3-7.4 5.2 5.2 0 0 0-9.8-1.3 3.9 3.9 0 0 0-.3 8.7Z"/>'],
      "kb-rain": ['<path d="M7.6 14.6h9.2a3.4 3.4 0 0 0 .3-6.8 4.9 4.9 0 0 0-9.2-1.2 3.6 3.6 0 0 0-.3 8Z"/>',
        '<path d="M8.8 18v2.4M12 17.6v3.2M15.2 18v2.4"/>'],
      "kb-storm": ['<path d="M7.6 14.2h9.2a3.4 3.4 0 0 0 .3-6.8 4.9 4.9 0 0 0-9.2-1.2 3.6 3.6 0 0 0-.3 8Z"/>',
        '<path d="M12.6 16.4 10.4 20h3l-1.4 2.6"/>'],
      "kb-car": ['<path d="M3 13.5h18M5.5 13.5 7 8.2A2 2 0 0 1 8.9 6.8h6.2A2 2 0 0 1 17 8.2l1.5 5.3"/>',
        '<path d="M3 13.5v3.2h18v-3.2"/>', '<circle cx="7.2" cy="17.4" r="1.5"/>', '<circle cx="16.8" cy="17.4" r="1.5"/>']
    };
    for (const [id, d] of Object.entries(paths)) {
      const sym = document.createElementNS(NS, "symbol");
      sym.setAttribute("id", id);
      sym.setAttribute("viewBox", "0 0 24 24");
      sym.setAttribute("fill", "none");
      sym.setAttribute("stroke", "currentColor");
      sym.setAttribute("stroke-width", "1.6");
      sym.setAttribute("stroke-linecap", "round");
      sym.innerHTML = d.join("");
      defs.appendChild(sym);
    }
    svg.appendChild(defs);
    return svg;
  },

  label (text) {
    return this.el("span", "kb-lbl", text);
  },

  buildRail () {
    const rail = this.el("aside", "kb-rail");
    const now = new Date();

    // clock
    const cblock = this.el("div");
    const clock = this.el("div", "kb-clock");
    const t = this.fmtClock(now);
    clock.appendChild(this.el("b", null, t.time));
    clock.appendChild(this.el("span", null, t.ap));
    cblock.appendChild(clock);
    cblock.appendChild(this.el("div", "kb-date",
      now.toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric" })));
    rail.appendChild(cblock);

    rail.appendChild(this.buildNow());
    const rain = this.buildRain();
    if (rain) rail.appendChild(rain);
    const week = this.buildSixDay();
    if (week) rail.appendChild(week);

    rail.appendChild(this.el("div", "kb-rail-fill"));
    const commute = this.buildCommute();
    if (commute) rail.appendChild(commute);

    return rail;
  },

  buildNow () {
    const block = this.el("div");
    // "Now" over a two-day-old temperature is a straight lie, and the deck's
    // saved-data bar is on the other side of the screen from this number. Fix it
    // where the claim is made: an hour of slack for a missed fetch cycle, then
    // the label itself stops saying "now".
    const stale = this.weatherAsOf && Date.now() - this.weatherAsOf > 3600000;
    block.appendChild(this.label(stale
      ? `Last reading · ${this.fmtDayShort(new Date(this.weatherAsOf))}`
      : "Now"));

    const w = this.weather;
    if (!w || !w.current) {
      block.appendChild(this.el("div", "kb-muted", this.errors.weather ? "Weather unavailable" : "Loading weather..."));
      return block;
    }

    const cur = w.current;
    const row = this.el("div", "kb-now");
    row.appendChild(this.svgIcon(this.iconFor(cur.weather?.[0]?.icon), "kb-wx-icon"));
    row.appendChild(this.el("div", "kb-temp", `${Math.round(cur.temp)}°`));
    const meta = this.el("div", "kb-now-meta");
    meta.appendChild(this.el("em", null, `Feels ${Math.round(cur.feels_like)}°`));
    const wind = this.config.units === "imperial" ? "mph" : "m/s";
    meta.appendChild(this.el("em", null, `Wind ${Math.round(cur.wind_speed)} ${wind}`));
    row.appendChild(meta);
    block.appendChild(row);

    const today = (w.daily || [])[0];
    const desc = cur.weather?.[0]?.description || "";
    const cond = desc.charAt(0).toUpperCase() + desc.slice(1);
    block.appendChild(this.el("div", "kb-cond",
      today ? `${cond} · high ${Math.round(today.temp.max)}°` : cond));
    return block;
  },

  buildRain () {
    const w = this.weather;
    if (!w || !w.hourly?.length) return null;

    const block = this.el("div", "kb-rain");
    block.appendChild(this.label("Rain"));

    const next = this.nextRain();
    const line = this.el("div", "kb-rain-next");
    if (!next) {
      line.appendChild(this.el("span", null, "None expected this week"));
    } else if (next.precise) {
      const when = this.daysUntil(next.start) === 0 ? "" : `${this.relDay(next.start)} `;
      line.appendChild(this.el("span", null, "Next "));
      line.appendChild(this.el("b", null, `${when}${this.fmtTime(next.start)}–${this.fmtTime(next.end)}`));
      line.appendChild(this.el("span", null, " · "));
      line.appendChild(this.el("b", null, `${this.rainAmount(next.total)} ${this.rainUnit()}`));
      if (next.desc) line.appendChild(this.el("em", null, ` ${next.desc}`));
    } else {
      // Past the hourly window: name the day, and say so rather than implying
      // a precision the feed does not have.
      line.appendChild(this.el("span", null, "Next "));
      line.appendChild(this.el("b", null, this.relDay(next.start)));
      line.appendChild(this.el("span", null, " · "));
      line.appendChild(this.el("b", null, `${this.rainAmount(next.total)} ${this.rainUnit()}`));
      line.appendChild(this.el("em", null, " (time not forecast yet)"));
    }
    block.appendChild(line);

    // next 12h chance strip
    const nowMs = Date.now();
    const hours = w.hourly.filter((h) => h.dt * 1000 >= nowMs - 1800000).slice(0, 12);
    if (hours.length) {
      const strip = this.el("div", "kb-strip");
      for (const h of hours) {
        const bar = this.el("i");
        bar.style.height = `${Math.max(2, Math.round((h.pop || 0) * 100))}%`;
        bar.title = `${this.fmtTime(new Date(h.dt * 1000))} ${Math.round((h.pop || 0) * 100)}%`;
        strip.appendChild(bar);
      }
      block.appendChild(strip);

      const hrs = this.el("div", "kb-strip-hours");
      const marks = [0, Math.floor(hours.length / 3), Math.floor((hours.length * 2) / 3), hours.length - 1];
      for (const i of [...new Set(marks)]) {
        hrs.appendChild(this.el("span", null, this.fmtTime(new Date(hours[i].dt * 1000))));
      }
      block.appendChild(hrs);
    }
    return block;
  },

  buildSixDay () {
    const w = this.weather;
    if (!w || !w.daily?.length) return null;

    const block = this.el("div");
    block.appendChild(this.label("Six day"));
    const grid = this.el("div", "kb-week");

    for (const d of w.daily.slice(0, 6)) {
      const day = new Date(d.dt * 1000);
      const col = this.el("div");
      col.appendChild(this.el("span", "kb-week-d",
        day.toLocaleDateString(undefined, { weekday: "short" })));
      col.appendChild(this.svgIcon(this.iconFor(d.weather?.[0]?.icon), "kb-week-ic"));
      col.appendChild(this.el("span", "kb-week-hi", Math.round(d.temp.max)));
      col.appendChild(this.el("span", "kb-week-lo", Math.round(d.temp.min)));
      const mm = d.rain || 0;
      col.appendChild(this.el("span", `kb-week-rn${mm > 0 ? "" : " kb-dry"}`,
        mm > 0 ? this.rainAmount(mm) : "—"));
      grid.appendChild(col);
    }
    block.appendChild(grid);
    return block;
  },

  buildCommute () {
    const c = this.commute;
    if (!c && !this.errors.commute) return null;

    const block = this.el("div", "kb-commute");
    block.appendChild(this.label(c?.label ? `Drive to ${c.label}` : "Commute"));
    if (!c) {
      block.appendChild(this.el("div", "kb-muted", "Traffic unavailable"));
      return block;
    }
    const row = this.el("div", "kb-commute-row");
    row.appendChild(this.svgIcon("kb-car", "kb-car-icon"));
    row.appendChild(this.el("span", "kb-commute-big", `${c.minutes} min`));
    block.appendChild(row);
    // Only worth saying when it is meaningfully worse than normal.
    if (c.typical && c.minutes - c.typical >= 5) {
      block.appendChild(this.el("div", "kb-commute-slow", `${c.minutes - c.typical} min slower than usual`));
    } else if (c.via) {
      block.appendChild(this.el("div", "kb-commute-via", c.via));
    }
    return block;
  },

  /* ----------------------------------------------------------------- deck */

  buildDeck () {
    const deck = this.el("div", "kb-deck");
    const stale = this.buildStaleBar();
    if (stale) deck.appendChild(stale);
    deck.appendChild(this.buildToday());
    // No school-age people configured -> no band at all, rather than an
    // empty labelled strip. The month grid gets the height instead.
    if (this.config.people.length) deck.appendChild(this.buildSchool());
    deck.appendChild(this.buildMonth());
    return deck;
  },

  // "as of Sat 4:12pm" for anything being served from the disk cache.
  //
  // The whole point of caching is that the board keeps showing a calendar while
  // offline -- which means it will confidently show a Tuesday that has since
  // changed. Unlabelled, that is worse than the blank screen it replaces,
  // because nobody re-checks a board that looks fine. One line, only present
  // when something really is stale, and specific about which thing and when.
  buildStaleBar () {
    const now = Date.now();
    const parts = [];
    const add = (label, asOf) => {
      if (!asOf) return;
      const d = new Date(asOf);
      const mins = Math.round((now - asOf) / 60000);
      const when = mins < 90
        ? `${mins}m ago`
        : `${this.fmtDayShort(d)} ${this.fmtTime(d)}`;
      parts.push(`${label} ${when}`);
    };
    for (const c of this.staleCalendars()) add(c.name, c.asOf);
    add("weather", this.weatherAsOf);
    add("commute", this.commuteAsOf);
    if (!parts.length) return null;

    const bar = this.el("div", "kb-stale");
    bar.appendChild(this.el("span", "kb-stale-tag", "Saved data"));
    bar.appendChild(this.el("span", "kb-stale-txt", parts.join(" · ")));
    // Name the likely cause rather than making someone guess -- every one of
    // these sources fails together for exactly one reason.
    if (this.errors.weather || this.errors.commute) {
      bar.appendChild(this.el("span", "kb-stale-why", "no network"));
    }
    return bar;
  },

  buildToday () {
    const now = new Date();
    const band = this.el("section", "kb-band");
    band.appendChild(this.label(`Today · ${now.toLocaleDateString(undefined,
      { weekday: "long", day: "numeric", month: "long" })}`));

    const today = this.eventsOn(now);
    const grid = this.el("div", "kb-today");

    const allday = this.el("div", "kb-allday");
    const facts = today.filter((ev) => ev.fullDayEvent);
    // School closures first: they are the ones that change the morning.
    facts.sort((a, b) => (this.isSchoolEvent(b) ? 1 : 0) - (this.isSchoolEvent(a) ? 1 : 0));
    for (const ev of facts) {
      const p = this.personFor(ev);
      const row = this.el("div", "kb-fact");
      row.style.setProperty("--c", ev.color || "var(--kb-ink-2)");
      row.appendChild(this.el("span", "kb-who", p ? p.name : (ev.calendarName || "")));
      row.appendChild(this.el("span", "kb-what", ev.title));
      allday.appendChild(row);
    }
    if (!facts.length) allday.appendChild(this.el("div", "kb-muted", "Nothing all day"));
    grid.appendChild(allday);

    const timed = this.el("div", "kb-timed");
    const allTimed = today
      .filter((ev) => !ev.fullDayEvent)
      .sort((a, b) => this.evStart(a) - this.evStart(b));
    // Drop events that have already finished before truncating, so a busy
    // morning cannot push the evening off the list. Only falls back to showing
    // past events when there is nothing upcoming left to show.
    const upcoming = allTimed.filter((ev) => this.evEnd(ev).getTime() >= now.getTime());
    const ordered = upcoming.length ? upcoming : allTimed;
    const rows = ordered.slice(0, this.config.maxTodayTimed);
    for (const ev of rows) {
      const done = this.evEnd(ev).getTime() < now.getTime();
      const row = this.el("div", `kb-ev${done ? " kb-done" : ""}`);
      row.style.setProperty("--c", ev.color || "var(--kb-ink-2)");
      row.appendChild(this.el("span", "kb-ev-t", this.fmtTime(this.evStart(ev))));
      row.appendChild(this.el("span", "kb-ev-n", ev.title));
      timed.appendChild(row);
    }
    // The grid says "+N more"; this band used to just stop at maxTodayTimed and
    // drop the rest with no trace, which is the worst version of a limit --
    // today is the one day you cannot afford to silently lose an event on.
    if (ordered.length > rows.length) {
      timed.appendChild(this.el("div", "kb-more",
        `+${ordered.length - rows.length} more today`));
    }
    if (!rows.length) timed.appendChild(this.el("div", "kb-muted", "Nothing scheduled"));
    grid.appendChild(timed);

    band.appendChild(grid);
    return band;
  },

  // Sorted list of upcoming day-starts on which this person has no school.
  closureDays (person, fromDays = 0, horizon = 200) {
    const start = this.addDays(this.startOfDay(new Date()), fromDays).getTime();
    const end = this.addDays(this.startOfDay(new Date()), horizon).getTime();
    const days = new Set();
    for (const ev of this.activeEvents()) {
      if (ev.calendarName !== person.calendar || !this.isNoSchool(ev)) continue;
      // Multi-day breaks cover a range, so walk every day they touch.
      let d = this.startOfDay(this.evStart(ev));
      const last = this.startOfDay(new Date(this.evEndMs(ev)));
      let guard = 0;
      while (d.getTime() <= last.getTime() && guard < 40) {
        const ms = d.getTime();
        if (ms >= start && ms <= end) days.add(ms);
        d = this.addDays(d, 1);
        guard += 1;
      }
    }
    return [...days].sort((a, b) => a - b);
  },

  // Only a first day close enough to be the useful headline. Without the
  // horizon, next year's first day appearing in a spring feed would make the
  // board announce "Starts Wed, Aug 12" all through May while school was
  // actually in session -- and this branch is now checked before "off today",
  // so it would win.
  firstDayFor (person, horizon = 60) {
    const now = this.startOfDay(new Date()).getTime();
    const limit = this.addDays(this.startOfDay(new Date()), horizon).getTime();
    const hits = this.activeEvents()
      .filter((ev) => ev.calendarName === person.calendar && this.isFirstDay(ev))
      .map((ev) => this.startOfDay(this.evStart(ev)).getTime())
      .filter((ms) => ms >= now && ms <= limit)
      .sort((a, b) => a - b);
    return hits.length ? new Date(hits[0]) : null;
  },

  buildSchool () {
    const band = this.el("section", "kb-band");
    band.appendChild(this.label("School"));
    const grid = this.el("div", "kb-school");

    const offTodaySets = [];

    for (const person of this.config.people) {
      const col = this.el("div", "kb-sch");
      const closures = this.closureDays(person, 0);
      const now = new Date();
      const todayMs = this.startOfDay(now).getTime();
      // The feeds list closures, never weekends -- no school publishes "closed
      // Saturday" -- so a weekend used to fall straight through to "In school".
      const closedToday = closures.includes(todayMs);
      const weekendToday = this.isWeekend(now);
      offTodaySets.push(new Set(closures));

      // Colour comes from the person's own calendar events so it cannot drift
      // out of sync with config.js.
      const sample = this.activeEvents().find((ev) => ev.calendarName === person.calendar);
      col.style.setProperty("--c", (sample && sample.color) || "var(--kb-ink-2)");

      const nm = this.el("span", "kb-sch-nm");
      nm.textContent = person.grade ? `${person.name} · ${person.grade}` : person.name;
      col.appendChild(nm);

      const firstDay = this.firstDayFor(person);
      const nextOff = closures.find((ms) => ms > todayMs);

      // Checked FIRST, ahead of the off-today branch: a child who has not
      // started yet is neither off nor in school, and "Starts Wed, Aug 12" is
      // the honest answer on a Saturday and on a closure day alike. Before this,
      // a closure day would have told you Sam was "Off today · back Tue" when
      // he had not had a first day yet.
      if (firstDay) {
        col.appendChild(this.el("span", "kb-sch-hl", `Starts ${this.relDay(firstDay)}`));
        const sub = this.el("span", "kb-sch-sub");
        sub.appendChild(this.el("span", null, `${person.school} · `));
        sub.appendChild(this.el("b", null, this.fmtDayShort(firstDay)));
        col.appendChild(sub);
      } else if (closedToday || weekendToday) {
        // A listed closure wins the label when both apply, because a break
        // spanning a weekend has a name and a return date worth reading.
        col.appendChild(this.el("span", "kb-sch-hl",
          closedToday ? "Off today" : "Weekend"));
        const sub = this.el("span", "kb-sch-sub");
        // The Riverside Charter feed is filtered down to closures so it carries no
        // first-day event -- walking to the next non-closure weekday gets the
        // same answer, and skips the weekend on the way.
        const back = this.nextSchoolDay(new Set(closures), now);
        sub.appendChild(this.el("span", null, `${person.school} · back `));
        sub.appendChild(this.el("b", null, this.fmtDayShort(back)));
        col.appendChild(sub);
      } else if (nextOff) {
        col.appendChild(this.el("span", "kb-sch-hl", "In school"));
        const sub = this.el("span", "kb-sch-sub");
        sub.appendChild(this.el("span", null, "Next off "));
        sub.appendChild(this.el("b", null, this.relDay(new Date(nextOff))));
        sub.appendChild(this.el("span", null, ` · ${this.plural(this.daysUntil(new Date(nextOff)), "day")}`));
        col.appendChild(sub);
      } else {
        col.appendChild(this.el("span", "kb-sch-hl", "In school"));
        col.appendChild(this.el("span", "kb-sch-sub", person.school));
      }
      grid.appendChild(col);
    }

    // Third column: the next day every school is shut, which is the one the
    // family actually plans around.
    if (offTodaySets.length > 1) {
      const todayMs = this.startOfDay(new Date()).getTime();
      const common = [...offTodaySets[0]]
        .filter((ms) => ms > todayMs && offTodaySets.every((s) => s.has(ms)))
        .sort((a, b) => a - b);
      const col = this.el("div", "kb-sch kb-sch-both");
      col.appendChild(this.el("span", "kb-sch-nm", "Both out"));
      if (common.length) {
        const d = new Date(common[0]);
        const title = this.closureTitle(d);
        const rel = this.relDay(d);
        col.appendChild(this.el("span", "kb-sch-hl", rel.charAt(0).toUpperCase() + rel.slice(1)));
        const sub = this.el("span", "kb-sch-sub");
        if (title) sub.appendChild(this.el("span", null, `${title} · `));
        sub.appendChild(this.el("b", null, this.fmtDayShort(d)));
        col.appendChild(sub);
      } else {
        col.appendChild(this.el("span", "kb-sch-hl", "—"));
        col.appendChild(this.el("span", "kb-sch-sub", "No shared day off ahead"));
      }
      grid.appendChild(col);
    }

    band.appendChild(grid);
    return band;
  },

  // Best human name for why everyone is off on a given day.
  closureTitle (day) {
    const hits = this.eventsOn(day).filter((ev) => this.isNoSchool(ev));
    for (const ev of hits) {
      const m = ev.title.match(/(labor day|thanksgiving break|winter break|spring break|fall break|holiday|memorial day|good friday|mlk|presidents day)/i);
      if (m) return m[1].replace(/\b\w/g, (c) => c.toUpperCase());
    }
    return hits.length ? hits[0].title.replace(/\s*-\s*no school/i, "") : null;
  },

  buildMonth () {
    const band = this.el("section", "kb-band kb-month");
    const weeks = Math.max(2, this.config.weeks);
    band.appendChild(this.label(`Next ${weeks} weeks`));

    const today = this.startOfDay(new Date());
    const start = this.addDays(today, -today.getDay()); // back to Sunday

    const dow = this.el("div", "kb-dow");
    for (let i = 0; i < 7; i += 1) {
      dow.appendChild(this.el("span", null,
        this.addDays(start, i).toLocaleDateString(undefined, { weekday: "short" })));
    }
    band.appendChild(dow);

    // Size each week row to its busiest day instead of giving all four an equal
    // share. Measured 2026-08-08: two weeks wanted 4+ rows and overflowed into
    // "+N more" while the other two needed one row each and sat mostly empty.
    // Equal rows spend the same height on both.
    //
    // A day's cost is the height of its events, not their count -- an all-day
    // chip is 27% taller than a timed line, so eight timed events need less room
    // than eight closures.
    const dayCost = (day) => {
      const on = this.eventsOn(day);
      const ad = on.filter((e) => e.fullDayEvent).length;
      return ad * this.GRID_U_CHIP + (on.length - ad) * this.GRID_U_MINI;
    };
    // Ceiling on what one day may demand, so a single pathological day cannot
    // starve the other three weeks.
    const cap = Math.max(1, this.config.maxPerCell) * this.GRID_U_CHIP;

    const want = [];
    for (let w = 0; w < weeks; w += 1) {
      let u = this.GRID_U_MINI;                 // never collapse below one row
      for (let i = 0; i < 7; i += 1) {
        u = Math.max(u, Math.min(cap, dayCost(this.addDays(start, w * 7 + i))));
      }
      want.push(u + this.GRID_U_HEADER);
    }

    // fr shares are purely proportional, which squeezes EVERY row when demand
    // exceeds the grid -- including a quiet week, straight past the height of its
    // own date numbers. Measured: a week wanting one row got 26.6px when its day
    // number alone needs 22.4px, so its "+1 more" line overflowed by 3px.
    //
    // Bringing total demand inside capacity first is what prevents that. Because
    // a quiet week's weight is exactly one row plus the header, `sum <= capacity`
    // is precisely the condition for every week to receive at least what it
    // asked for. Shave the greediest until it holds.
    const unitsTotal = this.gridUnitsTotal();
    const floor = this.GRID_U_MINI + this.GRID_U_HEADER;
    const sum = () => want.reduce((a, u) => a + u, 0);
    for (let guard = 0; sum() > unitsTotal && guard < 200; guard += 1) {
      const i = want.indexOf(Math.max(...want));
      if (want[i] <= floor) break;                 // nothing left to give
      want[i] = Math.max(floor, want[i] - this.GRID_U_MINI);
    }

    const body = this.el("div", "kb-weeks");
    // Header cost is inside each weight, or a one-event week gets squeezed below
    // the height of its own dates.
    body.style.gridTemplateRows = want.map((u) => `${u.toFixed(2)}fr`).join(" ");

    // What each week actually receives, in the same units -- this is what the
    // cells below fill against, so a busy week genuinely uses its extra height.
    const totalWant = sum();
    const budgetFor = (w) => unitsTotal * want[w] / totalWant - this.GRID_U_HEADER;

    // Record the container's share of the stage for the next render's budget.
    // Runs after this DOM is attached; writes one number and nothing else.
    requestAnimationFrame(() => {
      const h = body.getBoundingClientRect().height;
      const stage = this.stageEl ? this.stageEl.getBoundingClientRect().height : 0;
      if (h > 0 && stage > 0) this.weeksRatio = h / stage;
    });

    for (let w = 0; w < weeks; w += 1) {
      const row = this.el("div", "kb-wk");
      for (let i = 0; i < 7; i += 1) {
        const day = this.addDays(start, w * 7 + i);
        const isToday = this.dayKey(day) === this.dayKey(today);
        const isPast = day.getTime() < today.getTime();
        const cell = this.el("div", `kb-cell${isPast ? " kb-past" : ""}${isToday ? " kb-now-cell" : ""}`);

        const num = this.el("span", "kb-num", day.getDate());
        // Mark month rollovers so a bare "1" is not ambiguous.
        if (day.getDate() === 1) num.textContent = day.toLocaleDateString(undefined, { month: "short", day: "numeric" });
        cell.appendChild(num);

        // All-day chips take precedence: a closure matters more than a 2pm
        // appointment. Timed items fill whatever budget is left.
        const on = this.eventsOn(day);
        const allday = on.filter((e) => e.fullDayEvent);
        const timed = on.filter((e) => !e.fullDayEvent)
          .sort((a, b) => this.evStart(a) - this.evStart(b));
        // Fill by height, greedily, all-day chips first: a closure matters more
        // than a 2pm appointment. The "+N more" line costs height like anything
        // else, so it has to be paid for out of the same budget rather than
        // appended on top -- getting that wrong is what clipped cells before.
        const room = budgetFor(w);
        const total = allday.length + timed.length;
        const queue = allday.map((e) => ({ ev: e, u: this.GRID_U_CHIP, allDay: true }))
          .concat(timed.map((e) => ({ ev: e, u: this.GRID_U_MINI, allDay: false })));

        let used = 0;
        let take = 0;
        while (take < queue.length && used + queue[take].u <= room) {
          used += queue[take].u;
          take += 1;
        }
        // Anything left over needs a "+N more" line, which costs height too --
        // drop shown items until it fits. If it still does not fit with nothing
        // shown, the cell has no room for even one line and the marker is
        // suppressed rather than rendered over the cell below.
        let showMore = take < queue.length;
        if (showMore) {
          while (take > 0 && used + this.GRID_U_MORE > room) {
            take -= 1;
            used -= queue[take].u;
          }
          if (used + this.GRID_U_MORE > room) showMore = false;
        }
        const showChips = queue.slice(0, take).filter((q) => q.allDay).map((q) => q.ev);
        const showTimed = queue.slice(0, take).filter((q) => !q.allDay).map((q) => q.ev);
        const hidden = total - take;

        for (const ev of showChips) {
          const p = this.personFor(ev);
          const chip = this.el("div", "kb-chip",
            p ? `${p.name} · ${this.shortReason(ev)}` : ev.title);
          chip.style.setProperty("--c", ev.color || "var(--kb-ink-2)");
          chip.title = ev.title;
          cell.appendChild(chip);
        }
        for (const ev of showTimed) {
          const mini = this.el("div", "kb-mini");
          mini.style.setProperty("--c", ev.color || "var(--kb-ink-2)");
          mini.appendChild(this.el("span", null, `${this.fmtTime(this.evStart(ev))} ${ev.title}`));
          mini.title = ev.title;
          cell.appendChild(mini);
        }
        if (hidden > 0 && showMore) {
          cell.appendChild(this.el("div", "kb-more", `+${hidden} more`));
        }
        row.appendChild(cell);
      }
      body.appendChild(row);
    }
    band.appendChild(body);
    return band;
  }
});
