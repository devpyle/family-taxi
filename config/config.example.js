let config = {
  address: "localhost",
  port: 8080,
  basePath: "/",
  ipWhitelist: ["127.0.0.1", "::ffff:127.0.0.1", "::1"],

  useHttps: false,
  httpsPrivateKey: "",
  httpsCertificate: "",

  language: "en",
  locale: "en-US",
  logLevel: ["INFO", "LOG", "WARN", "ERROR"],
  timeFormat: 12,
  units: "imperial",   // or "metric" -- also change it in MMM-KitchenBoard below

  modules: [
    // If you use MMM-Remote-Control (installed separately) for switching
    // pages or restarting from your phone, its block goes here.

    {
      module: "calendar",
      header: "",
      config: {
	fetchInterval: 300000,
        broadcastEvents: true,
        broadcastPastEvents: true,
        maximumEntries: 1000,
        // These keyword -> icon rules are EXAMPLES tuned to one family's
        // feeds -- edit them to match the vocabulary YOUR calendars actually
        // use (a school might say "Staff Day" or "Studiedag" instead of
        // "Teacher Planning"; a religious school's feed has different fixture
        // events than a secular one's; no kids means you may want none of
        // these). Symbols are Font Awesome names.
        customEvents: [
          // Must stay ABOVE the "No School" rule. symbolsForEvent() breaks on
          // FIRST match (the colour loop is last-match-wins -- opposite), so
          // without this "Teacher Planning Day - No School" is claimed by the
          // rule below and renders with a ban icon instead of a chalkboard.
          // Anchored, so it cannot touch a "No School - Teacher Workday" or
          // "Teacher Appreciation Week" title. Symbol only, no colour.
          { keyword: "^Teacher Planning", symbol: "chalkboard-teacher" },
          { keyword: "No School", symbol: "ban", color: "#e06666" },
          { keyword: "Early Release", symbol: "clock", color: "#f6b26b" },
          { keyword: "First Day", symbol: "star", color: "#6aa84f" },
          { keyword: "Last Day", symbol: "star", color: "#6aa84f" },
          { keyword: "Report Cards", symbol: "file-alt", color: "#bbbbbb" },
          { keyword: "Trimester", symbol: "flag-checkered", color: "#bbbbbb" },
          // e.g. a parochial school's recurring fixtures:
          { keyword: "Mass", symbol: "church", color: "#b4a7d6" }
        ],
        // NOTE on customEvents: the `symbol` half is live, the `color` half is
        // not. This module has no `position` -- it runs headless purely to
        // broadcast to MMM-KitchenBoard. Symbols survive that trip
        // (symbolsForEvent runs during broadcastEvents), but colours are
        // applied in getDom(), which never runs, and MMM-KitchenBoard
        // colours each event by its CALENDAR colour. So to change a colour,
        // edit `calendars` below; keyword colour rules here do nothing until
        // this module is given a position and rendered as a list.
        calendars: [
          {
            symbol: "calendar-check",
            url: "https://calendar.google.com/calendar/ical/YOUR_FAMILY_CALENDAR_ID%40group.calendar.google.com/private-YOUR_SECRET/basic.ics",
            name: "Family",
            color: "#c3e04f"
          },
          {
            symbol: "graduation-cap",
            url: "http://localhost:8080/modules/your-school.ics",
            name: "St. Anne's",
            color: "#ff9e64"
          },
          // ---- Riverside Charter ------------------------------------------
          // Riverside publishes two public feeds; we use the Academic one (the
          // Activities feed is all games/clubs/concerts -- not wanted).
          // (many schools publish public Google Calendar feeds -- check yours)
          //
          // Only the green + yellow days off the school's paper calendar are
          // wanted (green = Teacher Planning Day, yellow = Holiday) -- i.e.
          // the days there is no school. Everything else is dropped:
          // dismissals, exams, grading periods, test dates, open houses,
          // dances, spirit events, graduation.
          //
          // Colour is one-per-school, NOT one-per-legend-swatch -- the "Slate
          // & Citrus" palette: periwinkle #82aaff for Riley here, orange
          // #ff9e64 for Sam at St. Anne's, citron #c3e04f for Family. Three
          // clearly separated hues, so a glance tells you whose school it is.
          // Riverside's own planning/holiday split is carried by the symbol
          // instead (chalkboard-teacher vs ban).
          //
          // Still split into TWO entries over the SAME feed because `symbol`
          // is per-calendar, so that is the only way to give the two kinds of
          // day different icons. The module has no include-list, so each
          // filter is an exclude-everything-else lookahead. To go back to
          // matching the paper calendar's legend, just set the first colour to
          // #6aa84f (green) and the second to #ffd966 (yellow).
          //
          // The ?view= params are load-bearing, not decoration: node_helper
          // keys fetchers by (moduleId + url), so two entries with an
          // identical url would collide and the second would silently reuse
          // the first one's filter. Google ignores the unknown param.
          {
            symbol: "chalkboard-teacher",
            url: "https://calendar.google.com/calendar/ical/YOUR_SCHOOL_CALENDAR_ID%40group.calendar.google.com/public/basic.ics?view=planning",
            name: "Riverside Charter",
            color: "#82aaff",
            // Keep only Teacher Planning Days (green on the paper calendar).
            excludedEvents: [
              { filterBy: "^(?!.*Teacher Planning).*$", regex: true }
            ]
          },
          {
            symbol: "ban",
            url: "https://calendar.google.com/calendar/ical/YOUR_SCHOOL_CALENDAR_ID%40group.calendar.google.com/public/basic.ics?view=holiday",
            name: "Riverside Charter",
            color: "#82aaff",
            // Keep holidays/breaks (yellow), minus anything the green feed
            // already claimed -- "Teacher Planning Day - No School" matches
            // both wordings and is green on the paper calendar.
            excludedEvents: [
              { filterBy: "(^(?!.*(?:Holiday|No School|Break)).*$)|(Teacher Planning)", regex: true }
            ]
          }
        ]
      }
    },

    {
      // The whole screen. Replaces clock + MMM-OneCallWeather + MMM-Traffic +
      // MMM-MonthlyCalendar; the `calendar` module above stays headless (no
      // `position`) purely to fetch the three feeds and broadcast
      // CALENDAR_EVENTS, which is where every event on the board comes from.
      module: "MMM-KitchenBoard",
      position: "fullscreen_below",
      config: {
        lat: "40.7128",
        lon: "-74.0060",
        owmKey: "YOUR_OPENWEATHERMAP_KEY",
        units: "imperial",       // or "metric"
        mapbox: {
          token: "pk.YOUR_MAPBOX_TOKEN",
          origin: "-74.0060,40.7128",
          destination: "-73.9857,40.7484",
          label: "Riverside Charter",
          via: "Main St \u00b7 Oak Ave"
        },
        // `calendar` must match the calendarName in `calendars` above exactly --
        // that string is how a broadcast event is traced back to a kid.
        people: [
          { calendar: "Riverside Charter", name: "Riley", school: "Riverside Charter", grade: "10th grade" },
          { calendar: "St. Anne's", name: "Sam", school: "St. Anne's School", grade: "kindergarten" }
        ],
        familyCalendar: "Family",
        // Regexes matched against school-calendar titles so the board knows
        // which events mean "no school" and "first day of school". Override
        // them if your school's feed (or language) words these differently:
        // noSchoolPattern: "no school|teacher planning|teacher workday|holiday|break",
        // firstDayPattern: "first day",
        // 4 weeks rather than 5, so a week row has room to grow.
        weeks: 4,
        // Week rows are sized by demand, and the grid's ~25-row capacity is what
        // actually constrains things -- when demand exceeds it the greediest week
        // is shaved automatically. So this only needs to be high enough not to
        // hide events a busy week could physically show: one week wanting 8 rows
        // gets ~230px, which fits 12. Verified an 8-event day renders all 8.
        maxPerCell: 10,
        updateInterval: 600000
      }
    },

    {
      // Voice -> calendar. Owns nothing on screen until you speak; the Python
      // listener does the real work (see modules/MMM-VoiceCalendar/).
      // fullscreen_above so the pending card draws over the board.
      module: "MMM-VoiceCalendar",
      position: "fullscreen_above",
      config: {
        pythonBin: "/home/pi/whisper-venv/bin/python",
        micDevice: "plughw:2,0", // YOUR mic's card differs: find it with `arecord -l`
        whisperModel: "tiny.en",
        wakePhrase: "hey calendar",
        confirmSeconds: 25,
        calendarId: "YOUR_FAMILY_CALENDAR_ID@group.calendar.google.com",
        gcalKeyFile: "/home/pi/.config/magic-mirror-gcal.json",
        // ---- The parsing LLM: pick ONE of these three shapes -------------
        // llmApi is the wire format, not the vendor. Local endpoints need no
        // key; hosted ones take any bearer token (an API key, or a token an
        // OAuth flow minted) in a chmod-600 file.
        //
        // 1. Local (default) -- Ollama on the Pi or another LAN box:
        llmBaseUrl: "http://localhost:11434/v1",
        llmModel: "llama3.2",
        llmApi: "openai",
        //
        // 2. Hosted, OpenAI-compatible (OpenAI, Groq, Together, ...):
        // llmBaseUrl: "https://api.openai.com/v1",
        // llmModel: "gpt-4o-mini",
        // llmApi: "openai",
        // llmKeyFile: "/home/pi/.config/magic-mirror-llm.key",
        //
        // 3. Hosted, Anthropic-compatible (note: base WITHOUT /v1):
        // llmBaseUrl: "https://api.anthropic.com",
        // llmModel: "claude-haiku-4-5",
        // llmApi: "anthropic",
        // llmKeyFile: "/home/pi/.config/magic-mirror-llm.key",
        // ------------------------------------------------------------------
        // timeZone: "America/Chicago",  // IANA name; omit to use the Pi's system zone
        // `name` must match the enum the parser is given. Everything else is
        // context for working out WHO an unnamed event belongs to -- they all
        // land on the same family calendar either way, so this only decides
        // whether the title says a name.
        //
        // `grade` matters more than it looks. With school alone the parser put
        // "uniform pickup" on Riley and could not place "college visit" at all;
        // it had no way to know Sam is five and Riley is fifteen. `notes` is for
        // the local facts no roster implies -- add to it when a guess goes wrong.
        //
        // List everyone, including kids with no school calendar on the board --
        // a baby can't have events *addressed* to them, but "add Wren's 9-month
        // checkup" should still land titled with the right name. `grade` takes
        // anything ("preschool", "baby"); it is context for the parser, not an
        // enum.
        people: [
          { name: "Riley", school: "Riverside Charter High School",
            grade: "10th grade",
            notes: "no uniform; college visits and high-school activities are hers" },
          { name: "Sam", school: "St. Anne's School",
            grade: "kindergarten",
            notes: "wears a school uniform, so uniform pickups/sales are his" },
          { name: "Theo", school: "Little Oaks Preschool",
            grade: "preschool",
            notes: "half-day, mornings only -- anything after noon is not a school event" },
          { name: "Wren",
            grade: "baby",
            notes: "9 months old; pediatrician visits, vaccine appointments and daycare tours are hers" },
          { name: "Jordan", notes: "Alex's spouse; recurring weekday appointments are usually hers" },
          { name: "Alex" }
        ],
        defaultPerson: "family"
      }
    },

    // ---- Photos (optional) ------------------------------------------------
    // Install with `./setup.sh --with-photos`, then uncomment. SETUP.md's
    // Photos section is the source guide: `icloud:<token>` (Apple shared
    // album -- the best family-photo option) and `local:/path` work well,
    // `bing` works but caps at 8 stock images, and `chromecast`/`firetv`
    // are DEAD sources that render as a black box -- don't use them. For
    // Google Photos use MMM-GooglePhotos instead (OAuth setup, see its
    // README). Note MMM-KitchenBoard owns the full screen -- see SETUP.md
    // for the layout options that actually look right.
    //
    // {
    //   module: "MMM-Wallpaper",
    //   position: "fullscreen_below",
    //   config: {
    //     source: "icloud:B0abcXYZ",   // or "local:/home/pi/photos"
    //     slideInterval: 60 * 1000
    //   }
    // },

  ]
};

if (typeof module !== "undefined") {
  module.exports = config;
}
