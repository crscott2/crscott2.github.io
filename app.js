/* GSB Bay — client-side gather/parse/stoplight (static GitHub Pages). */
(function () {
  "use strict";

  const ET = "America/New_York";
  const KT_TO_MPH = 1.150779448;
  // Optional Cloudflare Worker (see worker/README.md). Empty = not used.
  // When set, it becomes the first buoy source; buoy.json (Action) stays as backup.
  const WORKER_URL = "https://gsb-buoy.crscott2.workers.dev/";
  const PLACE = "Great South Bay · Patchogue–Sayville";
  const BUOY_URL = "https://po.somas.stonybrook.edu/GSB/B1RT.html";
  // SoMAS B1RT.html sends no Access-Control-Allow-Origin. Order: SoMAS direct,
  // buoy.json (Actions) first, then NWS 44069, cors proxies, then direct SoMAS.
  const BUOY_PROXY = "https://api.allorigins.win/raw?url=" + encodeURIComponent(BUOY_URL);
  const NWS_44069 = "https://api.weather.gov/stations/44069/observations/latest";
  // Backup wind when the buoy wind is stale (same 90-min threshold the UI uses).
  const BUOY_STALE_MIN = 90;
  const AIRPORTS = [
    { id: "KISP", name: "Islip Airport" },
    { id: "KHWV", name: "Brookhaven Airport" },
  ];
  const OPEN_METEO =
    "https://api.open-meteo.com/v1/forecast?latitude=40.7097&longitude=-73.0578" +
    "&current=wind_speed_10m,wind_gusts_10m,wind_direction_10m&wind_speed_unit=kn&timezone=America%2FNew_York";
  const NDBC_44069 = "https://www.ndbc.noaa.gov/station_page.php?station=44069";
  const MARINE_TGFTP = "https://tgftp.nws.noaa.gov/data/forecasts/marine/coastal/an/anz345.txt";
  const CWF_LIST = "https://api.weather.gov/products/types/CWF/locations/OKX";
  const ALERTS_URL = "https://api.weather.gov/alerts/active?zone=ANZ345,NYZ080";
  // Weather Underground / weather.com hourly for Bayport 11705 (same source as WU site).
  const WU_ZIP = "11705";
  const WU_GEOCODE = "40.738,-73.052";
  const WU_API_KEY = "53b89abc03d14d7ab89abc03d1dd7ab6";
  const WU_HOURLY =
    "https://api.weather.com/v3/wx/forecast/hourly/15day" +
    "?apiKey=" + WU_API_KEY +
    "&geocode=" + encodeURIComponent(WU_GEOCODE) +
    "&units=e&language=en-US&format=json";
  const NWS_HOURLY = "https://api.weather.gov/gridpoints/OKX/65,49/forecast/hourly";
  const TIDES_BASE =
    "https://api.tidesandcurrents.noaa.gov/api/prod/datagetter" +
    "?product=predictions&application=GSBBay&datum=MLLW&station=8514322" +
    "&time_zone=gmt&units=english&format=json";

  function pad(n, w) {
    return String(n).padStart(w || 2, "0");
  }

  function mphOf(kt) {
    if (kt == null || Number.isNaN(Number(kt))) return null;
    return Math.round(Number(kt) * KT_TO_MPH);
  }

  function etParts(d) {
    const fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: ET,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    const o = {};
    for (const p of fmt.formatToParts(d)) {
      if (p.type !== "literal") o[p.type] = p.value;
    }
    let h = +o.hour;
    if (h === 24) h = 0;
    return { y: +o.year, mo: +o.month, d: +o.day, h: h, mi: +o.minute, s: +o.second };
  }

  function etOffset(d) {
    const p = etParts(d);
    const asUtc = Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s);
    const diffMin = Math.round((asUtc - d.getTime()) / 60000);
    const sign = diffMin >= 0 ? "+" : "-";
    const abs = Math.abs(diffMin);
    return sign + pad(Math.floor(abs / 60)) + ":" + pad(abs % 60);
  }

  function toEtIso(d) {
    const p = etParts(d);
    return (
      p.y +
      "-" +
      pad(p.mo) +
      "-" +
      pad(p.d) +
      "T" +
      pad(p.h) +
      ":" +
      pad(p.mi) +
      ":" +
      pad(p.s) +
      etOffset(d)
    );
  }

  function formatEtClock(d) {
    return new Intl.DateTimeFormat("en-US", {
      timeZone: ET,
      hour: "numeric",
      minute: "2-digit",
      hour12: true,
    })
      .format(d)
      .replace(/\u202f/g, " ")
      .replace(/\u00a0/g, " ");
  }

  function yyyymmddEt(d) {
    const p = etParts(d);
    return p.y + pad(p.mo) + pad(p.d);
  }

  function yyyymmddUtc(d) {
    return d.getUTCFullYear() + pad(d.getUTCMonth() + 1) + pad(d.getUTCDate());
  }

  /** NOAA time_zone=gmt stamps are "YYYY-MM-DD HH:MM" with no offset. */
  function parseNoaaGmt(tstr) {
    const m = String(tstr).match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/);
    if (!m) return null;
    return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], 0));
  }

  function parseNoaaEt(tstr) {
    const m = String(tstr).match(/^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})/);
    if (!m) return null;
    const y = +m[1], mo = +m[2], d = +m[3], h = +m[4], mi = +m[5];
    for (const off of ["-04:00", "-05:00"]) {
      const dt = new Date(m[1] + "-" + m[2] + "-" + m[3] + "T" + m[4] + ":" + m[5] + ":00" + off);
      const p = etParts(dt);
      if (p.y === y && p.mo === mo && p.d === d && p.h === h && p.mi === mi) return dt;
    }
    return new Date(m[1] + "-" + m[2] + "-" + m[3] + "T" + m[4] + ":" + m[5] + ":00-04:00");
  }

  function etMidnight(d) {
    const p = etParts(d);
    for (let add = 4; add <= 5; add++) {
      const dt = new Date(Date.UTC(p.y, p.mo - 1, p.d, add, 0, 0));
      const q = etParts(dt);
      if (q.y === p.y && q.mo === p.mo && q.d === p.d && q.h === 0 && q.mi === 0) return dt;
    }
    return new Date(Date.UTC(p.y, p.mo - 1, p.d, 5, 0, 0));
  }

  function nextEtMidnight(day0) {
    return etMidnight(new Date(day0.getTime() + 26 * 3600000));
  }

  /** Local clock time on day0's calendar date, or null if that clock time does not exist. */
  function etClockOnDay(day0, hour, minute) {
    const p = etParts(day0);
    const mi = minute || 0;
    for (let add = 4; add <= 5; add++) {
      const dt = new Date(Date.UTC(p.y, p.mo - 1, p.d, hour + add, mi, 0));
      const q = etParts(dt);
      if (q.y === p.y && q.mo === p.mo && q.d === p.d && q.h === hour && q.mi === mi) return dt;
    }
    return null;
  }

  function moonPhase(when) {
    when = when || new Date();
    const known = Date.UTC(2000, 0, 6, 18, 14, 0);
    const synodic = 29.530588853;
    const days = (when.getTime() - known) / 86400000;
    let age = days % synodic;
    if (age < 0) age += synodic;
    const idx = Math.floor((age / synodic) * 8 + 0.5) % 8;
    const symbols = Array.from({length: 8}, (_, i) => String.fromCodePoint(0x1F311 + i));
    const names = [
      "New moon",
      "Waxing crescent",
      "First quarter",
      "Waxing gibbous",
      "Full moon",
      "Waning gibbous",
      "Last quarter",
      "Waning crescent",
    ];
    return { symbol: symbols[idx], name: names[idx], ageDays: Math.round(age * 10) / 10 };
  }

  function fnum(s) {
    if (s == null || s === "") return null;
    const m = String(s).match(/(-?\d+(?:\.\d+)?)/);
    return m ? parseFloat(m[1]) : null;
  }

  function cell(html, label) {
    const esc = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp("<strong>" + esc + ":</strong></td>\\s*<td[^>]*>(.*?)</td>", "is");
    const m = html.match(re);
    if (!m) return null;
    return m[1].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  }

  function parseBuoy(html) {
    const dateS = cell(html, "Date");
    const timeS = cell(html, "Time");
    let observed = null;
    if (dateS && timeS) {
      const t = timeS.replace(/\s*GMT/i, "").trim();
      const dm = dateS.match(/(\d{1,2})-(\d{1,2})-(\d{4})/);
      const tm = t.match(/(\d{1,2}):(\d{2}):(\d{2})/);
      if (dm && tm) {
        observed = new Date(
          Date.UTC(+dm[3], +dm[1] - 1, +dm[2], +tm[1], +tm[2], +tm[3])
        );
      }
    }
    const air = cell(html, "Air Temperature") || "";
    const water = cell(html, "Water Temperature") || "";
    const airM = air.indexOf("F") >= 0 ? air.match(/\(([^)]*F)/) : null;
    const waterM = water.indexOf("F") >= 0 ? water.match(/\(([^)]*F)/) : null;
    const airF = fnum(airM ? airM[1] : air);
    const waterF = fnum(waterM ? waterM[1] : water);
    const windDir = cell(html, "Wind Direction") || "";
    let compass = null;
    let deg = null;
    const cm = windDir.match(/from the\s+([A-Z]+)/);
    if (cm) compass = cm[1];
    const dgm = windDir.replace(/\u00b0/g, "o").match(/(\d+)\s*o/);
    if (dgm) deg = parseInt(dgm[1], 10);
    let ageMin = null;
    if (observed) ageMin = Math.floor((Date.now() - observed.getTime()) / 60000);
    return {
      name: "GSB Buoy #1",
      source: BUOY_URL,
      observedEt: observed ? formatEtClock(observed) : null,
      observedIso: observed ? toEtIso(observed) : null,
      ageMin: ageMin,
      fetchedAt: toEtIso(new Date()),
      windKt: fnum(cell(html, "Wind Speed")),
      gustKt: fnum(cell(html, "Wind Gust")),
      windDir: compass,
      windDeg: deg,
      airF: airF,
      waterF: waterF,
      humidity: fnum(cell(html, "Humidity")),
    };
  }

  const COMPASS16 = ["N","NNE","NE","ENE","E","ESE","SE","SSE","S","SSW","SW","WSW","W","WNW","NW","NNW"];

  function compass16(deg) {
    if (deg == null || Number.isNaN(Number(deg))) return null;
    const d = ((Number(deg) % 360) + 360) % 360;
    return COMPASS16[Math.round(d / 22.5) % 16];
  }

  function nwsVal(obj) {
    if (!obj || obj.value == null) return null;
    const n = Number(obj.value);
    return Number.isNaN(n) ? null : n;
  }

  /** Wind speed → knots. 0 is calm and valid. Null value (often QC "Z") is missing. */
  function nwsSpeedKt(obj) {
    const n = nwsVal(obj);
    if (n == null) return null;
    const u = String((obj && obj.unitCode) || "").toLowerCase();
    if (u.indexOf("m_s") >= 0 || u.indexOf("m/s") >= 0) return n * 1.943844492;
    if (u.indexOf("knot") >= 0 || u.indexOf(":kn") >= 0 || u.indexOf(":kt") >= 0) return n;
    return n / 1.852; // NWS default wmoUnit:km_h-1
  }

  function parseNws44069(data) {
    const p = (data && data.properties) || {};
    const observed = p.timestamp ? new Date(p.timestamp) : null;
    const okObs = observed && !Number.isNaN(observed.getTime());
    const kmh = nwsVal(p.windSpeed);
    const gustKmh = nwsVal(p.windGust);
    const c = nwsVal(p.temperature);
    const rh = nwsVal(p.relativeHumidity);
    const deg = nwsVal(p.windDirection);
    let ageMin = null;
    if (okObs) ageMin = Math.floor((Date.now() - observed.getTime()) / 60000);
    return {
      name: "GSB Buoy #1",
      source: NDBC_44069,
      observedEt: okObs ? formatEtClock(observed) : null,
      observedIso: okObs ? toEtIso(observed) : null,
      ageMin: ageMin,
      fetchedAt: toEtIso(new Date()),
      windKt: kmh != null ? kmh / 1.852 : null,
      gustKt: gustKmh != null ? gustKmh / 1.852 : null,
      windDir: compass16(deg),
      windDeg: deg != null ? Math.round(deg) : null,
      airF: c != null ? c * 9 / 5 + 32 : null,
      waterF: null,
      humidity: rh != null ? Math.round(rh) : null,
    };
  }

  function titleCase(s) {
    return String(s).toLowerCase().replace(/(^|[^a-z])([a-z])/g, function (_a, a, b) {
      return a + b.toUpperCase();
    });
  }

  function parseMarine(text) {
    let block = text;
    const bm = text.match(/ANZ345[^\n]*\n([\s\S]*?)(?:\n\$\$|\nANZ\d{3}-|$)/);
    if (bm) block = bm[0];
    let issued = null;
    const im = block.match(/(\d{1,3}\s+[AP]M\s+EDT\s+\w+\s+\w+\s+\d+\s+\d{4})/);
    if (im) issued = im[1];
    const periods = [];
    const re = /\.([A-Z][A-Z0-9 /]+?)\.{3}([\s\S]*?)(?=\n\.|$)/g;
    let m;
    while ((m = re.exec(block))) {
      const body = m[2].replace(/\s+/g, " ").trim();
      periods.push({ name: titleCase(m[1].trim()), text: body });
    }
    return {
      zone: "ANZ345",
      zoneName: "South Shore Bays from Jones Inlet through Shinnecock Bay",
      issued: issued,
      periods: periods.slice(0, 6),
      source: MARINE_TGFTP,
    };
  }

  function packExtreme(p) {
    if (!p) return null;
    return {
      type: p.type === "H" ? "High" : "Low",
      time: formatEtClock(p.t),
      iso: toEtIso(p.t),
      ft: Math.round(p.v * 100) / 100,
    };
  }

  function parseTides(data) {
    const preds = data.predictions || [];
    const now = new Date();
    const parsed = [];
    for (const p of preds) {
      const t = parseNoaaGmt(p.t);
      if (!t) continue;
      parsed.push({ t: t, v: parseFloat(p.v), type: p.type });
    }
    parsed.sort(function (a, b) { return a.t - b.t; });
    const nxtH = parsed.find(function (p) { return p.t > now && p.type === "H"; });
    const nxtL = parsed.find(function (p) { return p.t > now && p.type === "L"; });
    let prev = null;
    for (const p of parsed) {
      if (p.t <= now) prev = p;
      else break;
    }
    let state = null;
    if (prev && (nxtH || nxtL)) {
      const cands = [nxtH, nxtL].filter(Boolean);
      cands.sort(function (a, b) { return a.t - b.t; });
      state = cands[0].type === "H" ? "rising" : "falling";
    }
    return {
      station: "8514322",
      stationName: "Patchogue",
      state: state,
      nextHigh: packExtreme(nxtH),
      nextLow: packExtreme(nxtL),
      source: "https://tidesandcurrents.noaa.gov/noaatidepredictions.html?id=8514322",
      extremes: parsed.map(packExtreme),
    };
  }

  function windTideFlow(buoy, tides) {
    if (!buoy || !tides || buoy.windDeg == null || !tides.state) return null;
    const state = tides.state;
    let currentEast, currentName, currentDir;
    if (state === "rising") {
      currentEast = 1.0; currentName = "flood"; currentDir = "west to east";
    } else if (state === "falling") {
      currentEast = -1.0; currentName = "ebb"; currentDir = "east to west";
    } else {
      return null;
    }
    let slackKind = null;
    const now = new Date();
    let best = 999.0;
    const cands = (tides.extremes || []).slice();
    if (tides.nextHigh) cands.push(tides.nextHigh);
    if (tides.nextLow) cands.push(tides.nextLow);
    for (const ext of cands) {
      if (!ext || !ext.iso) continue;
      const tt = new Date(ext.iso);
      if (Number.isNaN(tt.getTime())) continue;
      const mins = Math.abs(tt.getTime() - now.getTime()) / 60000;
      if (mins <= 40 && mins < best) {
        best = mins;
        const typ = (ext.type || "").toLowerCase();
        slackKind = typ.charAt(0) === "h" ? "high" : "low";
      }
    }
    const fromDeg = Number(buoy.windDeg);
    const ue = -Math.sin((fromDeg * Math.PI) / 180);
    let verdict, detail;
    if (slackKind === "high") {
      verdict = "slack_high";
      detail = "Slack high. Tide is standing near high.";
    } else if (slackKind === "low") {
      verdict = "slack_low";
      detail = "Slack low. Tide is standing near low.";
    } else if (Math.abs(ue) < 0.35) {
      verdict = "cross";
      detail = "Wind is mostly north/south. Not really with or against the east-west tide.";
    } else if (ue * currentEast > 0) {
      verdict = "with";
      detail = "Wind and tide are moving the same way.";
    } else {
      verdict = "against";
      detail = "Wind against tide.";
    }
    const labels = {
      with: "Wind with tide",
      against: "Wind against tide",
      cross: "Cross tide",
      slack_high: "Slack high",
      slack_low: "Slack low",
      turning: "Tide turning",
    };
    return {
      verdict: verdict,
      label: labels[verdict],
      tide: currentName,
      waterMoves: currentDir,
      windFrom: buoy.windDir,
      windDeg: buoy.windDeg,
      detail: detail,
    };
  }


  /** ET wall-clock → epoch ms (uses parseNoaaEt / etParts). */
  function etWallMs(base, dayOff, hour, minute) {
    const approx = new Date(etMidnight(base).getTime() + dayOff * 86400000 + 12 * 3600000);
    const p = etParts(approx);
    const dt = parseNoaaEt(
      p.y + "-" + pad(p.mo) + "-" + pad(p.d) + " " + pad(hour) + ":" + pad(minute || 0)
    );
    return dt ? dt.getTime() : null;
  }

  function etWeekdayUpper(d) {
    return new Intl.DateTimeFormat("en-US", { timeZone: ET, weekday: "long" })
      .format(d)
      .toUpperCase();
  }

  /**
   * Map a CWF period name to {start,end} epoch ms in ET, or null if unknown.
   * Empty name → [now, now+4h] (near-term catch-all).
   */
  function periodTimeRange(name, now) {
    now = now || new Date();
    const raw = String(name == null ? "" : name).trim();
    if (!raw) {
      const t = now.getTime();
      return { start: t, end: t + 4 * 3600 * 1000 };
    }
    const n = raw.toUpperCase().replace(/\s+/g, " ").trim();
    const pNow = etParts(now);

    if (/^(EARLY |LATE )?THIS MORNING$/.test(n)) {
      return { start: etWallMs(now, 0, 5, 0), end: etWallMs(now, 0, 12, 0) };
    }
    if (/^(REST OF )?THIS AFTERNOON$/.test(n)) {
      return { start: etWallMs(now, 0, 12, 0), end: etWallMs(now, 0, 18, 0) };
    }
    if (n === "THIS EVENING") {
      return { start: etWallMs(now, 0, 18, 0), end: etWallMs(now, 0, 22, 0) };
    }
    // OVERNIGHT: after 18:00 → next calendar morning 00–06; else tonight 18→06
    if (n === "OVERNIGHT") {
      if (pNow.h >= 18) {
        return { start: etWallMs(now, 1, 0, 0), end: etWallMs(now, 1, 6, 0) };
      }
      return { start: etWallMs(now, 0, 18, 0), end: etWallMs(now, 1, 6, 0) };
    }
    if (n === "TONIGHT" || n === "REST OF TONIGHT") {
      return { start: etWallMs(now, 0, 18, 0), end: etWallMs(now, 1, 6, 0) };
    }
    if (n === "TODAY" || n === "REST OF TODAY") {
      const dayStart = etWallMs(now, 0, 6, 0);
      const dayEnd = etWallMs(now, 0, 18, 0);
      const start = Math.max(now.getTime(), dayStart);
      return { start: start, end: dayEnd };
    }

    const WEEKDAYS = ["SUNDAY", "MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY", "FRIDAY", "SATURDAY"];
    let isNight = false;
    let dayToken = null;
    const nightM = n.match(/^([A-Z]+) NIGHT$/);
    if (nightM && WEEKDAYS.indexOf(nightM[1]) >= 0) {
      dayToken = nightM[1];
      isNight = true;
    } else if (WEEKDAYS.indexOf(n) >= 0) {
      dayToken = n;
      isNight = false;
    }
    if (dayToken) {
      for (let i = 0; i < 8; i++) {
        const approx = new Date(etMidnight(now).getTime() + i * 86400000 + 12 * 3600000);
        if (etWeekdayUpper(approx) !== dayToken) continue;
        if (isNight) {
          return { start: etWallMs(now, i, 18, 0), end: etWallMs(now, i + 1, 6, 0) };
        }
        return { start: etWallMs(now, i, 6, 0), end: etWallMs(now, i, 18, 0) };
      }
      return null;
    }

    // Unknown named period
    return null;
  }

  /**
   * Periods whose ET range overlaps [now, now+hours]. Default hours=4.
   * Sanity: at 08:00 ET, TONIGHT is excluded; THIS MORNING and THIS AFTERNOON
   * (window touches 12:00) are included. At 19:00 ET, TONIGHT is included.
   */
  function periodsInNextHours(periods, hours, now) {
    if (hours == null || hours === undefined) hours = 4;
    now = now || new Date();
    const t0 = now.getTime();
    const t1 = t0 + hours * 3600 * 1000;
    return (periods || []).filter(function (p) {
      const r = periodTimeRange(p && p.name, now);
      if (!r) return false;
      return r.start <= t1 && r.end > t0;
    });
  }

  function parseWaveFt(marine) {
    if (!marine) return [null, null];
    const periods = marine.periods || [];
    if (!periods.length) return [null, null];
    const text = periods[0].text || "";
    const m = text.match(/waves?\s+(\d+(?:\.\d+)?)(?:\s*(?:to|-)\s*(\d+(?:\.\d+)?))?\s*ft/i);
    if (!m) return [null, text];
    return [parseFloat(m[2] || m[1]), text];
  }

  function gfmt(n) { return String(Number(n)); }

  function driftStoplight(flow) {
    const rank = { green: 0, yellow: 1, red: 2 };
    if (!flow) return { color: "yellow", factors: [] };
    const factors = [];
    const v = flow.verdict;
    if (v === "against") factors.push(["wind-vs-tide", "red", "Wind against tide"]);
    else if (v === "with") factors.push(["wind-vs-tide", "green", "Wind with tide"]);
    else if (v === "slack_high" || v === "turning") {
      factors.push(["wind-vs-tide", "green", v === "slack_high" ? "Slack high" : "Tide turning"]);
    } else if (v === "slack_low") factors.push(["wind-vs-tide", "green", "Slack low"]);
    else if (v === "cross" || v) factors.push(["wind-vs-tide", "yellow", flow.label || "Cross tide"]);
    let color = "green";
    for (const f of factors) {
      if (rank[f[1]] > rank[color]) color = f[1];
    }
    if (!factors.length) color = "yellow";
    return {
      color: color,
      factors: factors.map(function (f) { return { id: f[0], color: f[1], text: f[2] }; }),
    };
  }

  function stoplight(buoy, marine, flow, alerts, hourly) {
    const rank = { green: 0, yellow: 1, red: 2 };
    const factors = [];

    const kt = (buoy || {}).windKt;
    if (kt != null) {
      const bw = (buoy || {}).windBackup;
      const mph = mphOf(kt) + " mph" + (bw ? " (backup wind: " + bw.short + ")" : "");
      if (kt > 15) factors.push(["wind", "red", mph]);
      else if (kt < 10) factors.push(["wind", "green", mph]);
      else factors.push(["wind", "yellow", mph]);
    }

    // Near-term CWF only (~next 4 hours) so evening tstm/rain do not paint a fine morning yellow/red.
    const allPeriods = ((marine || {}).periods || []);
    let near = periodsInNextHours(allPeriods, 4);
    if (!near.length && allPeriods.length) near = [allPeriods[0]];
    const marineNear = { periods: near };

    const wave = parseWaveFt(marineNear)[0];
    if (wave != null) {
      if (wave > 2) factors.push(["waves", "red", gfmt(wave) + " ft"]);
      else if (wave <= 1) factors.push(["waves", "green", gfmt(wave) + " ft or less"]);
      else factors.push(["waves", "yellow", gfmt(wave) + " ft"]);
    }

    // Waves stay on marine CWF. Rain / t-storms / fog / sky use local hourly
    // Weather Underground for 11705 (next 4 hours only).
    const hours = (hourly && hourly.hours) || [];
    const wxBlob = hours.map(function (h) {
      // precipType is often "rain" even at 0% chance; only trust the phrase here.
      return String(h.phrase || "");
    }).join(" ").toLowerCase();
    const maxPop = hours.reduce(function (m, h) {
      const p = h.precipChance == null ? 0 : Number(h.precipChance);
      return p > m ? p : m;
    }, 0);
    const maxQpf = hours.reduce(function (m, h) {
      const q = h.qpf == null ? 0 : Number(h.qpf);
      return q > m ? q : m;
    }, 0);
    const hasThunderIcon = hours.some(function (h) {
      const c = Number(h.iconCode);
      return c === 37 || c === 38 || c === 39 || c === 40 || c === 41 || c === 42 || c === 47;
    });

    const activeAlerts = (alerts || []).filter(function (a) {
      return alertAffectsNow(a, 4);
    });

    const hasLightning = /\blightning\b/.test(wxBlob);
    const hasTstm =
      hasThunderIcon ||
      /\b(tstm|tstms|thunder|thunderstorms?|t-storms?|tstorms?)\b/.test(wxBlob);
    if (hasLightning) factors.push(["lightning", "red", "Lightning"]);
    else if (hasTstm) factors.push(["tstm", "yellow", "Thunderstorms in the forecast"]);

    let hasMarineWarn = false;
    for (const a of activeAlerts) {
      const ev = ((a.event || "") + " " + (a.headline || "")).toLowerCase();
      if (ev.indexOf("rip current") >= 0) continue;
      if (/\bstatement\b/.test(ev) && !/\b(watch|warning)\b/.test(ev) && ev.indexOf("special weather") < 0) continue;
      if (
        ev.indexOf("special weather") >= 0 ||
        ev.indexOf("special marine") >= 0 ||
        ev.indexOf("small craft") >= 0 ||
        /\bgale\b/.test(ev) ||
        ev.indexOf("hurricane") >= 0 ||
        ev.indexOf("storm warning") >= 0 ||
        ev.indexOf("storm watch") >= 0 ||
        /\b(watch|warning|advisory)\b/.test(ev)
      ) {
        hasMarineWarn = true;
        const when = a.window ? " · " + a.window : "";
        factors.push(["marine-warning", "red", (a.event || "Marine warning").trim() + when]);
        break;
      }
    }

    const hasDenseFog = /dense fog/.test(wxBlob);
    const hasPatchyFog = /patchy fog/.test(wxBlob);
    const hasFog = /\bfog\b/.test(wxBlob);
    if (hasDenseFog) factors.push(["fog", "red", "Dense fog"]);
    else if (hasPatchyFog) factors.push(["fog", "yellow", "Patchy fog"]);

    const rainHits = [];
    const rainRe = /\b((?:light\s+)?)(rain|showers?|drizzle)\b/g;
    let rm;
    while ((rm = rainRe.exec(wxBlob))) rainHits.push(rm);
    let hasLightRain = rainHits.some(function (x) { return String(x[1] || "").trim() === "light"; });
    let hasRain = rainHits.some(function (x) { return String(x[1] || "").trim() !== "light"; });
    if (!hasRain && !hasLightRain) {
      if (maxQpf >= 0.05 || maxPop >= 40) hasRain = true;
      else if (maxPop >= 20) hasLightRain = true;
    }
    if (hasRain) factors.push(["rain", "yellow", "Rain in the forecast"]);
    else if (hasLightRain) factors.push(["rain", "green", "Light rain"]);

    const hasFair = /\b(clear|sunny|fair|partly cloudy|mostly cloudy|mostly sunny|cloudy|p cloudy)\b/.test(wxBlob);
    if (hasFair && !hasTstm && !hasRain && !hasLightRain && !hasFog) {
      factors.push(["sky", "green", "Fair / cloudy skies"]);
    }

    let color = "green";
    for (const f of factors) {
      if (rank[f[1]] > rank[color]) color = f[1];
    }
    return {
      color: color,
      factors: factors.map(function (f) { return { id: f[0], color: f[1], text: f[2] }; }),
    };
  }

  async function getText(url, opts) {
    const r = await fetch(url, Object.assign({ cache: "no-store" }, opts || {}));
    if (!r.ok) throw new Error("HTTP " + r.status);
    return r.text();
  }

  async function getJson(url, opts) {
    return JSON.parse(await getText(url, opts));
  }

  function snapFreshEnough(snap) {
    if (!snap || snap.windKt == null) return false;
    if (snap.observedIso) {
      const t = Date.parse(snap.observedIso);
      if (!Number.isNaN(t)) {
        snap.ageMin = Math.floor((Date.now() - t) / 60000);
      }
    }
    // SoMAS B1 often posts only every ~30–60 min; Actions refreshes the file
    // more often. Accept a recent fetch even if observation age is a bit older.
    if (snap.fetchedAt) {
      const f = Date.parse(snap.fetchedAt);
      if (!Number.isNaN(f)) {
        const fetchAge = Math.floor((Date.now() - f) / 60000);
        if (fetchAge <= 30) return true;
      }
    }
    return snap.ageMin != null && snap.ageMin <= 90;
  }

  function obsMs(b) {
    const t = b && b.observedIso ? Date.parse(b.observedIso) : NaN;
    return Number.isNaN(t) ? 0 : t;
  }

  async function fetchBuoy() {
    // 1) same-origin buoy.json (GitHub Action; runs irregularly, often hours apart)
    // 2) NWS API 44069 (same buoy, no water temp)  3) allorigins proxy → SoMAS HTML
    // If every source is old (buoy itself offline), use the newest one we got.
    const workerUrl = (typeof window !== "undefined" && window.GSB_WORKER_URL) || WORKER_URL;
    let fromWorker = null;
    if (workerUrl) {
      try {
        fromWorker = await getJson(workerUrl);
        if (!fromWorker || !fromWorker.ok || fromWorker.windKt == null) fromWorker = null;
        else {
          if (obsMs(fromWorker)) fromWorker.ageMin = Math.floor((Date.now() - obsMs(fromWorker)) / 60000);
          if (obsMs(fromWorker) && fromWorker.ageMin <= BUOY_STALE_MIN) return fromWorker;
        }
      } catch (eW) { fromWorker = null; }
    }
    let snap = null;
    try {
      snap = await getJson((window.GSB_BASE || "./") + "buoy.json?t=" + Date.now());
      if (snap && !snap.sourceLabel) snap.sourceLabel = "SoMAS";
      if (snapFreshEnough(snap)) return snap;
    } catch (e) { snap = null; }
    let alt = null;
    try {
      alt = parseNws44069(
        await getJson(NWS_44069, { headers: { Accept: "application/geo+json" } })
      );
      alt.sourceLabel = "NWS 44069";
    } catch (eNws) {
      try {
        alt = parseBuoy(await getText(BUOY_PROXY));
        alt.sourceLabel = "SoMAS";
      } catch (eProxy) { alt = null; }
    }
    if (fromWorker && (!alt || obsMs(fromWorker) > obsMs(alt))) alt = fromWorker;
    let best = alt;
    if (snap && snap.windKt != null && (!alt || obsMs(snap) >= obsMs(alt))) best = snap;
    if (!best) throw new Error("all buoy sources failed");
    if (snap && obsMs(snap)) {
      snap.ageMin = Math.floor((Date.now() - obsMs(snap)) / 60000);
    }
    // Water temp backfill from buoy.json (≤6 h old), labeled with its time.
    if (best !== snap && best.waterF == null && snap && snap.waterF != null && obsMs(snap) &&
        Date.now() - obsMs(snap) <= 6 * 3600000) {
      best.waterF = snap.waterF;
      best.waterAsOf = snap.observedEt;
    }
    return best;
  }

  async function fetchMarine() {
    try {
      const list = await getJson(CWF_LIST, { headers: { Accept: "application/ld+json" } });
      const graph = list["@graph"] || [];
      if (!graph.length) throw new Error("no CWF products");
      const url = graph[0]["@id"] || "https://api.weather.gov/products/" + graph[0].id;
      const prod = await getJson(url, { headers: { Accept: "application/ld+json" } });
      const parsed = parseMarine(prod.productText || "");
      parsed.source = CWF_LIST;
      return parsed;
    } catch (e) {
      const parsed = parseMarine(await getText(MARINE_TGFTP));
      parsed.source = MARINE_TGFTP;
      return parsed;
    }
  }

  async function fetchTides() {
    const now = new Date();
    const start = new Date(now.getTime() - 6 * 3600 * 1000);
    const end = new Date(now.getTime() + 48 * 3600 * 1000);
    const hiloUrl = TIDES_BASE + "&interval=hilo&begin_date=" + yyyymmddUtc(start) + "&end_date=" + yyyymmddUtc(end);
    const tides = parseTides(await getJson(hiloUrl));
    const day0 = etMidnight(now);
    const day1 = nextEtMidnight(day0);
    // GMT dates that cover this local civil day, including a 23h or 25h DST day.
    const curveUrl = TIDES_BASE + "&interval=6&begin_date=" + yyyymmddUtc(day0) +
      "&end_date=" + yyyymmddUtc(new Date(day1.getTime() - 60000));
    try {
      const curveRaw = await getJson(curveUrl);
      const curve = [];
      for (const p of curveRaw.predictions || []) {
        const t = parseNoaaGmt(p.t);
        if (!t || t < day0 || t >= day1) continue;
        const mins = Math.round((t.getTime() - day0.getTime()) / 60000);
        curve.push({ m: mins, v: Math.round(parseFloat(p.v) * 1000) / 1000 });
      }
      curve.sort(function (a, b) { return a.m - b.m; });
      tides.curve = curve;
      const dp = etParts(day0);
      tides.day = dp.y + "-" + pad(dp.mo) + "-" + pad(dp.d);
      tides.dayStart = day0.toISOString();
      tides.dayMinutes = Math.round((day1.getTime() - day0.getTime()) / 60000);
      tides.nowMin = Math.round((now.getTime() - day0.getTime()) / 60000);
      const ticks = [];
      for (let h = 0; h <= 24; h++) {
        const dt = h === 24 ? day1 : etClockOnDay(day0, h, 0);
        if (!dt) continue;
        const m = Math.round((dt.getTime() - day0.getTime()) / 60000);
        const short = h === 0 || h === 24 ? "12a" : h === 12 ? "12p" : h < 12 ? h + "a" : (h - 12) + "p";
        ticks.push({ m: m, label: pad(h % 24) + ":00", short: short });
      }
      tides.ticks = ticks;
      for (let i = 0; i < (tides.extremes || []).length; i++) {
        const e = tides.extremes[i];
        const dt = e && e.iso ? new Date(e.iso) : null;
        if (dt && !Number.isNaN(dt.getTime())) e.m = Math.round((dt.getTime() - day0.getTime()) / 60000);
      }
    } catch (ce) {
      tides.curve = [];
      tides._curveError = String(ce && ce.message ? ce.message : ce);
    }
    return tides;
  }

  function parseWuLocalTime(s) {
    if (!s) return null;
    // WU uses -0400; Date needs -04:00
    const norm = String(s).replace(/([+-]\d{2})(\d{2})$/, "$1:$2");
    const d = new Date(norm);
    return Number.isNaN(d.getTime()) ? null : d;
  }

  function hoursInNext(hours, windowHours, now) {
    now = now || new Date();
    const t0 = now.getTime();
    const t1 = t0 + (windowHours == null ? 4 : windowHours) * 3600 * 1000;
    return (hours || []).filter(function (h) {
      if (!h || !h.start) return false;
      const start = h.start.getTime();
      const end = start + 3600 * 1000;
      return end > t0 && start <= t1;
    });
  }

  function parseWuHourly(data) {
    const times = (data && data.validTimeLocal) || [];
    const out = [];
    for (let i = 0; i < times.length; i++) {
      const start = parseWuLocalTime(times[i]);
      if (!start) continue;
      out.push({
        start: start,
        phrase: (data.wxPhraseLong && data.wxPhraseLong[i]) || (data.wxPhraseShort && data.wxPhraseShort[i]) || "",
        precipChance: data.precipChance ? data.precipChance[i] : null,
        precipType: data.precipType ? data.precipType[i] : null,
        qpf: data.qpf ? data.qpf[i] : null,
        iconCode: data.iconCode ? data.iconCode[i] : null,
      });
    }
    return {
      source: "Weather Underground",
      zip: WU_ZIP,
      hours: hoursInNext(out, 4),
    };
  }

  function parseNwsHourly(data) {
    const periods = ((data && data.properties) || {}).periods || [];
    const out = [];
    for (const p of periods) {
      const start = p.startTime ? new Date(p.startTime) : null;
      if (!start || Number.isNaN(start.getTime())) continue;
      const pop = p.probabilityOfPrecipitation && p.probabilityOfPrecipitation.value;
      out.push({
        start: start,
        phrase: p.shortForecast || "",
        precipChance: pop == null ? null : pop,
        precipType: null,
        qpf: null,
        iconCode: null,
      });
    }
    return {
      source: "NWS hourly",
      zip: WU_ZIP,
      hours: hoursInNext(out, 4),
    };
  }

  async function fetchHourlyWx() {
    try {
      return parseWuHourly(await getJson(WU_HOURLY));
    } catch (e1) {
      return parseNwsHourly(
        await getJson(NWS_HOURLY, { headers: { Accept: "application/geo+json", "User-Agent": "GSBBay/1.0" } })
      );
    }
  }

  function formatAlertWhen(iso) {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return null;
    const clock = formatEtClock(d);
    const day = new Intl.DateTimeFormat("en-US", {
      timeZone: ET,
      weekday: "short",
    }).format(d);
    return clock + " " + day;
  }

  function alertWindow(a) {
    const start = a && a.onset ? formatAlertWhen(a.onset) : null;
    const end = a && a.ends ? formatAlertWhen(a.ends) : null;
    if (start && end) return start + " to " + end;
    if (end) return "until " + end;
    if (start) return "from " + start;
    return null;
  }

  function alertAffectsNow(a, hours) {
    if (!a) return false;
    if (hours == null) hours = 4;
    const now = Date.now();
    const start = a.onset ? Date.parse(a.onset) : NaN;
    const end = a.ends ? Date.parse(a.ends) : NaN;
    if (!Number.isNaN(end) && end <= now) return false;
    if (!Number.isNaN(start)) return start <= now + hours * 3600000;
    return true;
  }

  async function fetchAlerts() {
    const data = await getJson(ALERTS_URL, { headers: { Accept: "application/geo+json" } });
    const out = [];
    for (const f of data.features || []) {
      const p = f.properties || {};
      const event = p.event || "";
      if (event.toLowerCase().indexOf("rip current") >= 0) continue;
      const item = {
        event: event,
        headline: p.headline || event,
        severity: p.severity,
        onset: p.onset || null,
        ends: p.ends || null,
        description: (p.description || "").trim(),
        instruction: (p.instruction || "").trim(),
      };
      item.window = alertWindow(item);
      item.affectsNow = alertAffectsNow(item, 4);
      out.push(item);
    }
    return out;
  }

  function buoyWindStale(b) {
    if (!b || b.windKt == null || Number.isNaN(Number(b.windKt))) return true;
    let age = b.ageMin;
    if (b.observedIso) {
      const t = Date.parse(b.observedIso);
      if (!Number.isNaN(t)) age = Math.floor((Date.now() - t) / 60000);
    }
    return age == null || age > BUOY_STALE_MIN;
  }

  function airportObs(ap, p) {
    p = p || {};
    const t = p.timestamp ? Date.parse(p.timestamp) : NaN;
    const windKt = nwsSpeedKt(p.windSpeed);
    if (Number.isNaN(t) || windKt == null) return null;
    let ageMin = Math.floor((Date.now() - t) / 60000);
    if (ageMin > BUOY_STALE_MIN) return null;
    if (ageMin < 0) ageMin = 0;
    const gustKt = nwsSpeedKt(p.windGust);
    const deg = nwsVal(p.windDirection);
    return {
      kind: "airport",
      station: ap.id,
      name: ap.name,
      t: t,
      ageMin: ageMin,
      windKt: windKt,
      gustKt: gustKt,
      windDeg: deg != null ? Math.round(deg) : null,
      windDir: compass16(deg),
      observedEt: formatEtClock(new Date(t)),
    };
  }

  async function fetchAirport(ap) {
    const headers = { Accept: "application/geo+json" };
    const base = "https://api.weather.gov/stations/" + ap.id + "/observations";
    // /latest and the newest list rows are often 5-min partials with windSpeed
    // null (QC Z). A speed from earlier in the hour can sit several rows down.
    // 90 min of 5-min slots is 18, so read past a run of nulls. Calm 0 is usable.
    let obs = null;
    try {
      const latest = await getJson(base + "/latest", { headers: headers });
      obs = airportObs(ap, latest && latest.properties);
    } catch (eLatest) { obs = null; }
    if (obs) return obs;
    const list = await getJson(base + "?limit=20", { headers: headers });
    const features = (list && list.features) || [];
    for (let i = 0; i < features.length; i++) {
      const cand = airportObs(ap, features[i] && features[i].properties);
      if (cand && (!obs || cand.t > obs.t)) obs = cand;
    }
    if (!obs) throw new Error(ap.id + ": no wind");
    return obs;
  }

  async function fetchModelWind() {
    const data = await getJson(OPEN_METEO);
    const c = (data && data.current) || {};
    if (c.wind_speed_10m == null) throw new Error("open-meteo: no wind");
    const deg = c.wind_direction_10m;
    return {
      kind: "model",
      name: "Open-Meteo",
      windKt: Number(c.wind_speed_10m),
      gustKt: c.wind_gusts_10m != null ? Number(c.wind_gusts_10m) : null,
      windDeg: deg != null ? Math.round(deg) : null,
      windDir: compass16(deg),
      validEt: c.time || null,
    };
  }

  function tagBackup(bw) {
    if (bw.kind === "model") {
      bw.label = "Model estimate · Open-Meteo · not measured";
      bw.short = "model est.";
      bw.cardLabel = "Wind (backup) · Open-Meteo";
      return bw;
    }
    bw.label = "Measured · " + bw.name + " (" + bw.station + ") · " +
      (bw.ageMin < 2 ? "just now" : bw.ageMin + " min ago");
    bw.note = "land station";
    bw.short = bw.station;
    bw.cardLabel = "Wind (backup) · " + bw.name + " (" + bw.station + ")";
    return bw;
  }

  /** KISP whenever it has a usable reading within 90 min, else KHWV, else Open-Meteo. */
  async function fetchBackupWind() {
    for (let i = 0; i < AIRPORTS.length; i++) {
      try {
        return tagBackup(await fetchAirport(AIRPORTS[i]));
      } catch (eAp) { /* try the next station */ }
    }
    try {
      return tagBackup(await fetchModelWind());
    } catch (e) {
      return null;
    }
  }

  /** If buoy wind is stale, swap in backup wind; air/water/age stay from the buoy. */
  async function withBackupWind(buoy) {
    if (!buoyWindStale(buoy)) return buoy;
    const bw = await fetchBackupWind();
    if (!bw) return buoy;
    const b = Object.assign({}, buoy || { name: "GSB Buoy #1", airF: null, waterF: null, ageMin: null });
    b.buoyWind = buoy ? { windKt: buoy.windKt, gustKt: buoy.gustKt, windDir: buoy.windDir, windDeg: buoy.windDeg, observedEt: buoy.observedEt } : null;
    b.windKt = bw.windKt;
    b.gustKt = bw.gustKt;
    b.windDir = bw.windDir;
    b.windDeg = bw.windDeg;
    b.windBackup = bw;
    return b;
  }

  async function gather() {
    const out = {
      ok: true,
      fetchedAt: toEtIso(new Date()),
      place: PLACE,
      buoy: null,
      marine: null,
      tides: null,
      alerts: [],
      hourly: null,
      radar: {
        site: "KOKX",
        label: "NWS Upton radar",
        loop: "https://radar.weather.gov/ridge/standard/KOKX_loop.gif",
        latest: "https://radar.weather.gov/ridge/standard/KOKX_0.gif",
        page: "https://radar.weather.gov/station/KOKX",
      },
      errors: [],
    };

    await Promise.all([
      fetchBuoy().catch(function (e) {
        out.errors.push("buoy: " + (e && e.message ? e.message : e));
        return null;
      }).then(withBackupWind).then(function (b) { out.buoy = b; }).catch(function (e) {
        out.errors.push("wind: " + (e && e.message ? e.message : e));
      }),
      fetchMarine().then(function (m) { out.marine = m; }).catch(function (e) {
        out.errors.push("marine: " + (e && e.message ? e.message : e));
      }),
      fetchTides().then(function (t) {
        out.tides = t;
        if (t && t._curveError) {
          out.errors.push("tide-curve: " + t._curveError);
          delete t._curveError;
        }
      }).catch(function (e) {
        out.errors.push("tides: " + (e && e.message ? e.message : e));
      }),
      fetchAlerts().then(function (a) { out.alerts = a; }).catch(function (e) {
        out.errors.push("alerts: " + (e && e.message ? e.message : e));
      }),
      fetchHourlyWx().then(function (h) { out.hourly = h; }).catch(function (e) {
        out.errors.push("hourly: " + (e && e.message ? e.message : e));
      }),
    ]);

    try { out.flow = windTideFlow(out.buoy, out.tides); }
    catch (e) { out.errors.push("flow: " + (e && e.message ? e.message : e)); out.flow = null; }
    try { out.drift = driftStoplight(out.flow); }
    catch (e) {
      out.errors.push("drift: " + (e && e.message ? e.message : e));
      out.drift = { color: "yellow", factors: [] };
    }
    try { out.stoplight = stoplight(out.buoy, out.marine, out.flow, out.alerts, out.hourly); }
    catch (e) {
      out.errors.push("stoplight: " + (e && e.message ? e.message : e));
      out.stoplight = { color: "yellow", factors: [] };
    }
    if (out.buoy && Object.prototype.hasOwnProperty.call(out.buoy, "windKt")) {
      out.buoy.windMph = mphOf(out.buoy.windKt);
      out.buoy.gustMph = mphOf(out.buoy.gustKt);
    }
    if (out.tides && typeof out.tides === "object") out.tides.moon = moonPhase();
    else out.moon = moonPhase();
    return out;
  }

  window.GSB = {
    gather: gather,
    parseBuoy: parseBuoy,
    parseNws44069: parseNws44069,
    parseMarine: parseMarine,
    parseTides: parseTides,
    stoplight: stoplight,
    fetchBackupWind: fetchBackupWind,
    buoyWindStale: buoyWindStale,
    driftStoplight: driftStoplight,
    windTideFlow: windTideFlow,
    moonPhase: moonPhase,
    mphOf: mphOf,
    periodTimeRange: periodTimeRange,
    periodsInNextHours: periodsInNextHours,
    fetchHourlyWx: fetchHourlyWx,
    parseWuHourly: parseWuHourly,
  };
})();

/* Lamp crossfade.
   load() rebuilds #root with innerHTML, so the new lamps are brand-new nodes and
   a CSS transition would never fire. This remembers the last color of each light
   and, after a redraw, starts the new light on the OLD color, then switches to
   the new color so the ::after overlay can fade.
   Same color on redraw = no class change = no animation. */
(function () {
  const last = {};                       // key -> "red" | "yellow" | "green"
  const COLORS = ["red", "yellow", "green"];
  const colorOf = (el) => COLORS.find((c) => el.classList.contains("on-" + c));
  function apply(scope) {
    scope = scope || document;
    const lights = [
      ["main", scope.querySelector(".stoplight-wrap .stoplight")],
      ["drift", scope.querySelector(".drift-light.stoplight")],
    ];
    lights.forEach(([key, el]) => {
      if (!el) return;
      const now = colorOf(el);
      const prev = last[key];
      last[key] = now;
      if (!prev || prev === now) return;
      el.classList.remove("on-" + now);
      el.classList.add("on-" + prev);
      // Commit the old color before switching. rAF is unreliable here: iOS can
      // fire it before the first paint when the app returns to the foreground.
      el.getAnimations({ subtree: true }).forEach((a) => {   // drop any transition in flight
        if (a.constructor.name === "CSSTransition" && a.transitionProperty === "opacity") a.cancel();
      });
      void el.offsetWidth;
      el.classList.remove("on-" + prev);
      el.classList.add("on-" + now);
    });
  }
  window.GSBFade = { apply, _last: last };
})();

/* Wind number count.
   Counts the big SoMAS wind number from the old value to the new one over 600ms
   (ease-in-out cubic), whole numbers only. Runs ONLY when the number changed since
   the last draw: same value, first load, or "—" = no animation.
   The last value lives in memory, so a full page reload starts fresh with no count;
   returning via pageshow / visibilitychange (which call load()) will count if the
   buoy value moved. */
(function () {
  const DURATION = 600;
  let last = null;
  let raf = 0;
  const ease = (p) => (p < 0.5 ? 4 * p * p * p : 1 - Math.pow(-2 * p + 2, 3) / 2);   // ease-in-out cubic
  function frame(el, from, to, p) {
    el.textContent = String(Math.round(from + (to - from) * ease(Math.min(1, Math.max(0, p)))));
  }
  function apply(scope) {
    const el = (scope || document).querySelector(".card.buoy .buoy-speed .big");
    if (!el) return;
    const to = parseInt(el.textContent, 10);
    const from = last;
    last = Number.isNaN(to) ? null : to;
    if (from == null || Number.isNaN(to) || from === to) return;
    if (window.matchMedia && matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    cancelAnimationFrame(raf);
    el.style.fontVariantNumeric = "tabular-nums";   // keeps width steady while counting
    const t0 = performance.now();
    frame(el, from, to, 0);
    const tick = (t) => {
      const p = (t - t0) / DURATION;
      frame(el, from, to, p);
      if (p < 1) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
  }
  window.GSBWind = { apply, frame, DURATION, _set: (v) => { last = v; } };
})();
