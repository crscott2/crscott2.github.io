/* GSB Lightning & Radar map. Live GOES-19 GLM flashes, IEM NEXRAD, NWS alerts. */
(function () {
  "use strict";

  /* Mouth of Browns River (USGS Brown Creek) at Sayville, NY. */
  var CENTER = [-73.0683, 40.7194];
  var HOME_ZOOM = 6.52;
  /* Red-free, colorblind-safe age ramp: hue + luminance + size. */
  var AGE_COLOR = {
    "0-5": "#FFE600",
    "5-15": "#00E5FF",
    "15-30": "#3B82F6",
    "30-60": "#94A3B8",
  };
  var AGE_SIZE = {
    "0-5": 1.01,
    "5-15": 0.84,
    "15-30": 0.70,
    "30-60": 0.55,
  };
  var AGE_OPACITY = {
    "0-5": 1,
    "5-15": 0.96,
    "15-30": 0.90,
    "30-60": 0.82,
  };
  var AGE_BUCKETS = ["0-5", "5-15", "15-30", "30-60"];
  var BOLT_OUTLINE = "#0F172A";
  var BOLT_PIXEL_RATIO = 3;
  var BOLT_CSS = 24;
  /* Classic lightning-bolt polygon in a 24×24 box. */
  var BOLT_PATH = [
    [15.4, 1.2],
    [6.0, 13.4],
    [11.6, 13.4],
    [8.8, 22.8],
    [18.6, 10.2],
    [12.8, 10.2],
  ];
  var SEV_FILL = {
    Extreme: "rgba(185, 28, 28, 0.28)",
    Severe: "rgba(234, 88, 12, 0.26)",
    Moderate: "rgba(202, 138, 4, 0.24)",
    Minor: "rgba(37, 99, 235, 0.20)",
    Unknown: "rgba(71, 85, 105, 0.20)",
  };
  var SEV_LINE = {
    Extreme: "#b91c1c",
    Severe: "#ea580c",
    Moderate: "#ca8a04",
    Minor: "#2563eb",
    Unknown: "#475569",
  };

  var state = {
    windowMin: 15,
    radar: true,
    warnings: false,
    map: null,
    popup: null,
    flashes: [],
    lightningMeta: null,
    warningsFc: { type: "FeatureCollection", features: [] },
    warningCount: 0,
    radarStamp: Date.now(),
    refreshTimer: 0,
    zoneCache: {},
  };

  function $(id) {
    return document.getElementById(id);
  }

  function dest(lon, lat, miles, bearingDeg) {
    var R = 3958.8;
    var br = (bearingDeg * Math.PI) / 180;
    var lat1 = (lat * Math.PI) / 180;
    var lon1 = (lon * Math.PI) / 180;
    var ang = miles / R;
    var lat2 = Math.asin(
      Math.sin(lat1) * Math.cos(ang) + Math.cos(lat1) * Math.sin(ang) * Math.cos(br)
    );
    var lon2 =
      lon1 +
      Math.atan2(
        Math.sin(br) * Math.sin(ang) * Math.cos(lat1),
        Math.cos(ang) - Math.sin(lat1) * Math.sin(lat2)
      );
    return [(lon2 * 180) / Math.PI, (lat2 * 180) / Math.PI];
  }

  function ringCoords(miles) {
    var pts = [];
    for (var i = 0; i <= 180; i++) pts.push(dest(CENTER[0], CENTER[1], miles, i * 2));
    return pts;
  }

  function haversineMi(lat1, lon1, lat2, lon2) {
    var R = 3958.8;
    var p1 = (lat1 * Math.PI) / 180;
    var p2 = (lat2 * Math.PI) / 180;
    var dphi = ((lat2 - lat1) * Math.PI) / 180;
    var dl = ((lon2 - lon1) * Math.PI) / 180;
    var a =
      Math.sin(dphi / 2) * Math.sin(dphi / 2) +
      Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) * Math.sin(dl / 2);
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
  }

  function bearingDeg(lat1, lon1, lat2, lon2) {
    var p1 = (lat1 * Math.PI) / 180;
    var p2 = (lat2 * Math.PI) / 180;
    var dl = ((lon2 - lon1) * Math.PI) / 180;
    var y = Math.sin(dl) * Math.cos(p2);
    var x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
    return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
  }

  function compass8(deg) {
    var dirs = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];
    return dirs[Math.round(deg / 45) % 8];
  }

  function ageBucket(ageMin) {
    if (ageMin <= 5) return "0-5";
    if (ageMin <= 15) return "5-15";
    if (ageMin <= 30) return "15-30";
    return "30-60";
  }

  function ageLabel(ageMin) {
    if (ageMin < 1) return "just now";
    if (ageMin === 1) return "1 min ago";
    return Math.round(ageMin) + " min ago";
  }

  function radarTiles() {
    return (
      "https://mesonet.agron.iastate.edu/cache/tile.py/1.0.0/nexrad-n0q-900913/{z}/{x}/{y}.png?t=" +
      state.radarStamp
    );
  }

  function emptyFc() {
    return { type: "FeatureCollection", features: [] };
  }

  function ringsFc() {
    return {
      type: "FeatureCollection",
      features: [10, 25, 50].map(function (mi) {
        return {
          type: "Feature",
          properties: { mi: mi, label: mi + " mi" },
          geometry: { type: "LineString", coordinates: ringCoords(mi) },
        };
      }),
    };
  }

  function ringLabelsFc() {
    var bearings = { 10: 0, 25: 48, 50: 0 };
    return {
      type: "FeatureCollection",
      features: [10, 25, 50].map(function (mi) {
        return {
          type: "Feature",
          properties: { label: mi + " mi" },
          geometry: { type: "Point", coordinates: dest(CENTER[0], CENTER[1], mi, bearings[mi]) },
        };
      }),
    };
  }

  function centerFc() {
    return {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          properties: {},
          geometry: { type: "Point", coordinates: CENTER },
        },
      ],
    };
  }

  function boltImageId(bucket) {
    return "strike-bolt-" + bucket;
  }

  function traceBolt(ctx) {
    ctx.beginPath();
    for (var i = 0; i < BOLT_PATH.length; i++) {
      var pt = BOLT_PATH[i];
      if (i === 0) ctx.moveTo(pt[0], pt[1]);
      else ctx.lineTo(pt[0], pt[1]);
    }
    ctx.closePath();
  }

  function makeBoltImage(fill, crisp) {
    var canvas = document.createElement("canvas");
    canvas.width = BOLT_CSS * BOLT_PIXEL_RATIO;
    canvas.height = BOLT_CSS * BOLT_PIXEL_RATIO;
    var ctx = canvas.getContext("2d");
    ctx.scale(BOLT_PIXEL_RATIO, BOLT_PIXEL_RATIO);
    ctx.clearRect(0, 0, BOLT_CSS, BOLT_CSS);
    ctx.lineJoin = "round";
    ctx.lineCap = "round";

    /* Hairline outline first, then fill on top so the stroke never eats the color. */
    traceBolt(ctx);
    ctx.strokeStyle = BOLT_OUTLINE;
    ctx.lineWidth = crisp ? 1.55 : 1.45;
    ctx.stroke();

    traceBolt(ctx);
    ctx.fillStyle = fill;
    ctx.fill();

    return ctx.getImageData(0, 0, canvas.width, canvas.height);
  }

  function registerStrikeIcons(map) {
    if (!map || !map.addImage) return;
    AGE_BUCKETS.forEach(function (bucket) {
      var id = boltImageId(bucket);
      if (map.hasImage && map.hasImage(id)) return;
      map.addImage(id, makeBoltImage(AGE_COLOR[bucket], bucket === "0-5"), {
        pixelRatio: BOLT_PIXEL_RATIO,
      });
    });
  }

  function flashesFc() {
    var now = Date.now();
    var maxAge = state.windowMin;
    var feats = [];
    (state.flashes || []).forEach(function (f) {
      var t = Date.parse(f.t);
      if (Number.isNaN(t)) return;
      var ageMin = (now - t) / 60000;
      if (ageMin < -1 || ageMin > maxAge) return;
      var bucket = ageBucket(Math.max(0, ageMin));
      feats.push({
        type: "Feature",
        properties: {
          age: bucket,
          color: AGE_COLOR[bucket],
          ageMin: Math.max(0, ageMin),
        },
        geometry: { type: "Point", coordinates: [f.lon, f.lat] },
      });
    });
    return { type: "FeatureCollection", features: feats };
  }

  function setText(id, text) {
    var el = $(id);
    if (el) el.textContent = text;
  }

  function updateSummary() {
    var now = Date.now();
    var closest = null;
    (state.flashes || []).forEach(function (f) {
      var t = Date.parse(f.t);
      if (Number.isNaN(t)) return;
      var ageMin = (now - t) / 60000;
      if (ageMin < -1 || ageMin > state.windowMin) return;
      var mi = f.mi != null ? f.mi : haversineMi(CENTER[1], CENTER[0], f.lat, f.lon);
      if (!closest || mi < closest.mi) {
        closest = { mi: mi, ageMin: ageMin, lat: f.lat, lon: f.lon };
      }
    });
    if (!state.lightningMeta) {
      setText("lr-closest", "Lightning feed unavailable");
    } else if (!state.lightningMeta.ok) {
      setText("lr-closest", "GLM parse failed");
    } else if (!closest) {
      setText("lr-closest", "None in last " + state.windowMin + " min");
    } else {
      var brg = compass8(bearingDeg(CENTER[1], CENTER[0], closest.lat, closest.lon));
      setText(
        "lr-closest",
        Math.round(closest.mi) + " mi " + brg + " · " + ageLabel(closest.ageMin)
      );
    }

    if (state.warningCount < 0) setText("lr-warn", "Warnings unavailable");
    else if (!state.warningCount) setText("lr-warn", "None active");
    else setText("lr-warn", state.warningCount + " active nearby");

    var pill = $("lr-status");
    if (!pill) return;
    if (!state.lightningMeta) {
      pill.textContent = "GLM unavailable";
      return;
    }
    var gen = Date.parse(state.lightningMeta.generatedAt || "");
    var age = Number.isNaN(gen) ? null : Math.floor((Date.now() - gen) / 60000);
    if (!state.lightningMeta.ok) pill.textContent = "GLM error";
    else if (age != null && age > 20) pill.textContent = "GLM " + age + " min old";
    else pill.textContent = "Live · GOES-19";
  }

  function applyLayerVisibility() {
    var map = state.map;
    if (!map || !map.getLayer) return;
    if (map.getLayer("radar")) {
      map.setLayoutProperty("radar", "visibility", state.radar ? "visible" : "none");
    }
    ["warnings-fill", "warnings-line"].forEach(function (id) {
      if (map.getLayer(id)) {
        map.setLayoutProperty(id, "visibility", state.warnings ? "visible" : "none");
      }
    });
  }

  function refreshStrikeLayer() {
    var map = state.map;
    if (!map || !map.getSource || !map.getSource("strikes")) return;
    map.getSource("strikes").setData(flashesFc());
    updateSummary();
  }

  function addSourcesAndLayers(map) {
    map.addSource("rings", { type: "geojson", data: ringsFc() });
    map.addSource("ring-labels", { type: "geojson", data: ringLabelsFc() });
    map.addSource("center", { type: "geojson", data: centerFc() });
    map.addSource("strikes", { type: "geojson", data: flashesFc() });
    map.addSource("warnings", { type: "geojson", data: state.warningsFc });
    map.addSource("radar", {
      type: "raster",
      tiles: [radarTiles()],
      tileSize: 256,
      attribution: "NEXRAD © IEM / NWS",
    });

    map.addLayer({
      id: "radar",
      type: "raster",
      source: "radar",
      paint: { "raster-opacity": 0.72, "raster-fade-duration": 0 },
    });
    map.addLayer({
      id: "warnings-fill",
      type: "fill",
      source: "warnings",
      layout: { visibility: state.warnings ? "visible" : "none" },
      paint: {
        "fill-color": [
          "match",
          ["get", "severity"],
          "Extreme",
          SEV_FILL.Extreme,
          "Severe",
          SEV_FILL.Severe,
          "Moderate",
          SEV_FILL.Moderate,
          "Minor",
          SEV_FILL.Minor,
          SEV_FILL.Unknown,
        ],
      },
    });
    map.addLayer({
      id: "warnings-line",
      type: "line",
      source: "warnings",
      layout: { visibility: state.warnings ? "visible" : "none" },
      paint: {
        "line-width": 2,
        "line-color": [
          "match",
          ["get", "severity"],
          "Extreme",
          SEV_LINE.Extreme,
          "Severe",
          SEV_LINE.Severe,
          "Moderate",
          SEV_LINE.Moderate,
          "Minor",
          SEV_LINE.Minor,
          SEV_LINE.Unknown,
        ],
      },
    });
    map.addLayer({
      id: "rings",
      type: "line",
      source: "rings",
      paint: {
        "line-color": "rgba(40,48,58,0.78)",
        "line-width": 1.6,
        "line-dasharray": [2, 2],
      },
    });
    map.addLayer({
      id: "ring-labels",
      type: "symbol",
      source: "ring-labels",
      layout: {
        "text-field": ["get", "label"],
        "text-size": 12,
        "text-font": ["Noto Sans Regular"],
        "text-offset": [0, -0.7],
        "text-allow-overlap": true,
      },
      paint: {
        "text-color": "#1c2430",
        "text-halo-color": "rgba(255,255,255,0.92)",
        "text-halo-width": 1.6,
      },
    });
    registerStrikeIcons(map);
    map.addLayer({
      id: "strikes",
      type: "symbol",
      source: "strikes",
      layout: {
        "icon-image": [
          "match",
          ["get", "age"],
          "0-5",
          "strike-bolt-0-5",
          "5-15",
          "strike-bolt-5-15",
          "15-30",
          "strike-bolt-15-30",
          "strike-bolt-30-60",
        ],
        "icon-size": [
          "match",
          ["get", "age"],
          "0-5",
          AGE_SIZE["0-5"],
          "5-15",
          AGE_SIZE["5-15"],
          "15-30",
          AGE_SIZE["15-30"],
          AGE_SIZE["30-60"],
        ],
        "icon-allow-overlap": true,
        "icon-ignore-placement": true,
        "icon-padding": 0,
        "icon-anchor": "center",
      },
      paint: {
        "icon-opacity": [
          "match",
          ["get", "age"],
          "0-5",
          AGE_OPACITY["0-5"],
          "5-15",
          AGE_OPACITY["5-15"],
          "15-30",
          AGE_OPACITY["15-30"],
          AGE_OPACITY["30-60"],
        ],
      },
    });
    map.addLayer({
      id: "center-halo",
      type: "circle",
      source: "center",
      paint: { "circle-radius": 8.2, "circle-color": "#111111" },
    });
    map.addLayer({
      id: "center-dot",
      type: "circle",
      source: "center",
      paint: { "circle-radius": 5.6, "circle-color": "#f5c518" },
    });
  }

  function bindControls() {
    var min15 = $("lr-15");
    var min60 = $("lr-60");
    var radar = $("lr-radar");
    var warnings = $("lr-warnings");
    var zin = $("lr-zoom-in");
    var zout = $("lr-zoom-out");
    var rec = $("lr-recenter");
    function syncButtons() {
      if (min15) min15.classList.toggle("on", state.windowMin === 15);
      if (min60) min60.classList.toggle("on", state.windowMin === 60);
      if (radar) radar.classList.toggle("on", state.radar);
      if (warnings) warnings.classList.toggle("on", state.warnings);
    }
    if (min15)
      min15.onclick = function () {
        state.windowMin = 15;
        syncButtons();
        refreshStrikeLayer();
      };
    if (min60)
      min60.onclick = function () {
        state.windowMin = 60;
        syncButtons();
        refreshStrikeLayer();
      };
    if (radar)
      radar.onclick = function () {
        state.radar = !state.radar;
        syncButtons();
        applyLayerVisibility();
      };
    if (warnings)
      warnings.onclick = function () {
        state.warnings = !state.warnings;
        syncButtons();
        applyLayerVisibility();
      };
    if (zin)
      zin.onclick = function () {
        if (state.map) state.map.zoomIn({ duration: 0 });
      };
    if (zout)
      zout.onclick = function () {
        if (state.map) state.map.zoomOut({ duration: 0 });
      };
    if (rec)
      rec.onclick = function () {
        if (state.map) state.map.jumpTo({ center: CENTER, zoom: HOME_ZOOM });
      };
    syncButtons();
  }

  async function getJson(url, headers) {
    var r = await fetch(url, { cache: "no-store", headers: headers || {} });
    if (!r.ok) throw new Error("HTTP " + r.status);
    return r.json();
  }

  async function loadLightning() {
    var data = null;
    try {
      data = await getJson(
        "https://raw.githubusercontent.com/crscott2/crscott2.github.io/data/lightning.json?t=" +
          Date.now()
      );
    } catch (e) {
      try {
        data = await getJson("./lightning.json?t=" + Date.now());
      } catch (e2) {
        data = null;
      }
    }
    if (!data) {
      state.lightningMeta = null;
      state.flashes = [];
    } else {
      state.lightningMeta = data || {};
      state.flashes = (data && data.flashes) || [];
    }
    refreshStrikeLayer();
  }

  function zoneUrl(ugc) {
    if (!ugc || ugc.length < 3) return null;
    var kind = ugc.charAt(2) === "C" ? "county" : ugc.charAt(2) === "Z" ? "forecast" : null;
    if (!kind) return null;
    return "https://api.weather.gov/zones/" + kind + "/" + ugc;
  }

  async function zoneGeometry(ugc) {
    if (state.zoneCache[ugc]) return state.zoneCache[ugc];
    var url = zoneUrl(ugc);
    if (!url) return null;
    try {
      var z = await getJson(url, { Accept: "application/geo+json" });
      state.zoneCache[ugc] = z.geometry || null;
      return state.zoneCache[ugc];
    } catch (e) {
      state.zoneCache[ugc] = null;
      return null;
    }
  }

  function featureNearBay(geom) {
    if (!geom) return false;
    var coords = [];
    function walk(c) {
      if (!c) return;
      if (typeof c[0] === "number") coords.push(c);
      else c.forEach(walk);
    }
    walk(geom.coordinates);
    for (var i = 0; i < coords.length; i++) {
      if (haversineMi(CENTER[1], CENTER[0], coords[i][1], coords[i][0]) <= 80) return true;
    }
    return false;
  }

  async function loadWarnings() {
    var headers = { Accept: "application/geo+json" };
    var areas = ["NY", "NJ", "CT"];
    var features = [];
    try {
      var packs = await Promise.all(
        areas.map(function (area) {
          return getJson("https://api.weather.gov/alerts/active?area=" + area, headers);
        })
      );
      for (var p = 0; p < packs.length; p++) {
        var list = (packs[p] && packs[p].features) || [];
        for (var i = 0; i < list.length; i++) {
          var f = list[i];
          var props = f.properties || {};
          var event = String(props.event || "");
          if (event.toLowerCase().indexOf("rip current") >= 0) continue;
          var geom = f.geometry;
          if (!geom) {
            var ugcs = (props.geocode || {}).UGC || [];
            var polys = [];
            for (var u = 0; u < ugcs.length; u++) {
              var g = await zoneGeometry(ugcs[u]);
              if (g) polys.push(g);
            }
            if (polys.length === 1) geom = polys[0];
            else if (polys.length > 1) {
              geom = {
                type: "GeometryCollection",
                geometries: polys,
              };
            }
          }
          if (!geom) continue;
          var pieces =
            geom.type === "GeometryCollection" ? geom.geometries || [] : [geom];
          var near = pieces.some(featureNearBay);
          if (!near) continue;
          pieces.forEach(function (piece) {
            features.push({
              type: "Feature",
              properties: {
                event: event || "Alert",
                severity: props.severity || "Unknown",
                headline: props.headline || event || "Alert",
                area: props.areaDesc || "",
              },
              geometry: piece,
            });
          });
        }
      }
      state.warningsFc = { type: "FeatureCollection", features: features };
      state.warningCount = features.length;
    } catch (e) {
      state.warningsFc = emptyFc();
      state.warningCount = -1;
    }
    if (state.map && state.map.getSource && state.map.getSource("warnings")) {
      state.map.getSource("warnings").setData(state.warningsFc);
    }
    updateSummary();
  }

  function refreshRadar() {
    state.radarStamp = Date.now();
    var map = state.map;
    if (!map || !map.getSource || !map.getSource("radar")) return;
    var src = map.getSource("radar");
    if (src.setTiles) src.setTiles([radarTiles()]);
  }

  function destroyMap() {
    if (state.popup) {
      try {
        state.popup.remove();
      } catch (e) {}
      state.popup = null;
    }
    if (state.map) {
      try {
        state.map.remove();
      } catch (e2) {}
      state.map = null;
    }
  }

  function mount() {
    var wrap = $("mapwrap");
    var container = $("gsb-map");
    if (!wrap || !container || !window.maplibregl) {
      setText("lr-closest", "Map unavailable");
      return;
    }
    destroyMap();
    if (window.maplibregl.setWorkerUrl) {
      window.maplibregl.setWorkerUrl("vendor/maplibre-gl-csp-worker.js");
    }
    var map = new window.maplibregl.Map({
      container: container,
      style: "https://tiles.openfreemap.org/styles/positron",
      center: CENTER,
      zoom: HOME_ZOOM,
      attributionControl: false,
      fadeDuration: 0,
      pitchWithRotate: false,
      dragRotate: false,
    });
    state.map = map;
    bindControls();
    map.on("load", function () {
      addSourcesAndLayers(map);
      applyLayerVisibility();
      map.on("click", "warnings-fill", function (e) {
        var f = e.features && e.features[0];
        if (!f) return;
        var p = f.properties || {};
        if (state.popup) state.popup.remove();
        state.popup = new window.maplibregl.Popup({ closeButton: true, maxWidth: "240px" })
          .setLngLat(e.lngLat)
          .setHTML(
            "<strong>" +
              String(p.event || "Alert") +
              "</strong><br>" +
              String(p.severity || "") +
              (p.area ? "<br>" + String(p.area) : "")
          )
          .addTo(map);
      });
      map.on("mouseenter", "warnings-fill", function () {
        map.getCanvas().style.cursor = "pointer";
      });
      map.on("mouseleave", "warnings-fill", function () {
        map.getCanvas().style.cursor = "";
      });
      loadLightning();
      loadWarnings();
    });
    map.on("error", function () {
      /* tile errors stay silent; summary rows report feed status */
    });
    if (state.refreshTimer) clearInterval(state.refreshTimer);
    state.refreshTimer = setInterval(function () {
      if (document.hidden) return;
      refreshRadar();
      loadLightning();
      loadWarnings();
      refreshStrikeLayer();
    }, 60000);
    updateSummary();
  }

  window.GSBLR = {
    mount: mount,
    _state: state,
  };
})();
