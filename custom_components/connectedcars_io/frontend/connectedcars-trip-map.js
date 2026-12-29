/* Trip map card for Connectedcars.io.
 * Routes come over Home Assistant's authenticated WebSocket, tiles from Home
 * Assistant's own map proxy, and MapLibre from this folder. Nothing is loaded
 * from any other host. */
const VENDOR = new URL("./vendor/", import.meta.url).href;
const SOURCE = "cc-trips";
const TOKEN_HEADER = "X-Map-Tiles-Token";
const TOKEN_REFRESH = 10 * 60 * 1000;
const DATA_REFRESH = 5 * 60 * 1000;
const COLORS = ["#4a9fe0", "#e8843c", "#3ddc8a", "#c58af9", "#ffc93c", "#ff7a6e"];
// Moving the car in a driveway is not worth a row in the list.
const MIN_KM = 0.1;
const RANGES = [1, 3, 7, 30];
const SEVERITY = { high: "#ff4d42", medium: "#ff9a3c", low: "#ffd35c" };

const TEXT = {
  da: {
    day: "1 dag", days: "dage", none: "Ingen ture i perioden",
    loading: "Henter ture …", error: "Kunne ikke hente ture", partial: "Nogle ture kunne ikke hentes",
    truncated: "Kun de nyeste 200 ture pr. bil vises", webgl: "Browseren mangler WebGL2, så kortet kan ikke vises",
    tiles: "Baggrundskortet er ikke tilgængeligt", fuel: "L", harsh: "hårde", unknown: "Ukendt",
    acceleration: "Acceleration", brake: "Opbremsning", speeding: "Fartoverskridelse",
    turn_left: "Venstresving", turn_right: "Højresving",
    high: "kraftig", medium: "middel", low: "let",
  },
  en: {
    day: "1 day", days: "days", none: "No trips in this period",
    loading: "Loading trips …", error: "Could not load trips", partial: "Some trips could not be loaded",
    truncated: "Only the latest 200 trips per car are shown", webgl: "This browser lacks WebGL2, so the map cannot be shown",
    tiles: "The base map is not available", fuel: "L", harsh: "harsh", unknown: "Unknown",
    acceleration: "Acceleration", brake: "Braking", speeding: "Speeding",
    turn_left: "Left turn", turn_right: "Right turn",
    high: "hard", medium: "medium", low: "light",
  },
};

const CSS = `
:host { display: block; height: 100%; }
ha-card { height: 100%; overflow: hidden; display: flex; flex-direction: column; }
.bar { display: flex; flex-wrap: wrap; gap: 8px; padding: 12px; align-items: center; }
.spacer { flex: 1; }
button { font: inherit; font-size: 14px; color: var(--primary-text-color); background: var(--secondary-background-color);
  border: 1px solid var(--divider-color); border-radius: 18px; padding: 6px 12px; cursor: pointer; }
button:focus-visible, .trip:focus-visible { outline: 2px solid var(--primary-color); outline-offset: 1px; }
.cars { display: flex; flex-wrap: wrap; gap: 6px; }
.car { border-color: var(--c); }
.car[aria-pressed="false"] { opacity: .45; border-style: dashed; }
.range button[aria-pressed="true"] { background: var(--primary-color); color: var(--text-primary-color); border-color: var(--primary-color); }
.range { display: flex; gap: 4px; }
.dot { display: inline-block; width: 10px; height: 10px; border-radius: 50%; margin-right: 7px; }
.body { flex: 1; display: flex; min-height: 0; }
.mapwrap { position: relative; flex: 1; min-width: 0; min-height: 260px; }
.map { position: absolute; inset: 0; }
.status { position: absolute; left: 50%; top: 12px; transform: translateX(-50%); z-index: 3; max-width: 90%;
  background: var(--card-background-color); color: var(--primary-text-color); border: 1px solid var(--divider-color);
  border-radius: 16px; padding: 6px 14px; font-size: 14px; pointer-events: none; }
.status:empty { display: none; }
.list { width: 310px; overflow-y: auto; border-left: 1px solid var(--divider-color); }
.trip { display: block; width: 100%; box-sizing: border-box; text-align: left; border: 0; border-left: 4px solid var(--c);
  border-bottom: 1px solid var(--divider-color); border-radius: 0; background: none; padding: 10px 12px; }
.trip[aria-pressed="true"] { background: var(--secondary-background-color); }
.trip b { font-weight: 600; }
.trip div { color: var(--secondary-text-color); font-size: 13px; margin-top: 3px; }
.pin { background: var(--c); color: #10151b; border: 2px solid #fff; border-radius: 14px; padding: 2px 9px;
  font: 600 13px var(--ha-font-family-body, Roboto, sans-serif); cursor: pointer; box-shadow: 0 1px 5px #0008; }
.event { width: 11px; height: 11px; border-radius: 50%; border: 2px solid #fff; background: var(--c); }
.end { width: 9px; height: 9px; border-radius: 50%; border: 3px solid var(--c); background: #fff; }
.maplibregl-popup-content { background: var(--card-background-color); color: var(--primary-text-color); font-size: 13px; padding: 8px 11px; }
.maplibregl-popup-tip { display: none; }
.narrow .body { flex-direction: column; }
.narrow .list { width: auto; max-height: 230px; border-left: 0; border-top: 1px solid var(--divider-color); }
`;

const el = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
};

class ConnectedCarsTripMap extends HTMLElement {
  static getStubConfig() {
    return { days: 3 };
  }

  setConfig(config) {
    if (config.days !== undefined && !(Number.isInteger(config.days) && config.days >= 1 && config.days <= 90)) {
      throw new Error("days must be a whole number from 1 to 90");
    }
    this._config = config;
    this._days = config.days || 3;
    this._hidden = new Set();
    this._selected = null;
    if (this._root) this._load(true);
  }

  getCardSize() {
    return 9;
  }

  getGridOptions() {
    return { columns: "full", rows: 9, min_rows: 6, min_columns: 6 };
  }

  set hass(hass) {
    const first = !this._hass;
    const dark = this._dark;
    const before = this._hass;
    this._hass = hass;
    this._dark = Boolean(hass.themes && hass.themes.darkMode);
    if (first) {
      if (this.isConnected) this._start();
      return;
    }
    if (this._map && dark !== this._dark) this._applyStyle();
    if (this._data && this._data.vehicles.some((v) => before.states[v.entity_id] !== hass.states[v.entity_id])) {
      this._drawCars();
    }
  }

  connectedCallback() {
    if (this._hass) this._start();
  }

  disconnectedCallback() {
    this._stop();
  }

  get _t() {
    const lang = this._config.language || (this._hass.locale && this._hass.locale.language) || "en";
    return TEXT[lang.slice(0, 2)] || TEXT.en;
  }

  get _lang() {
    return this._t === TEXT.da ? "da-DK" : "en-GB";
  }

  _start() {
    if (this._running) return;
    this._running = true;
    this._run = (this._run || 0) + 1;
    this._render();
    this._load(true);
    this._timers = [
      setInterval(() => !document.hidden && this._load(false), DATA_REFRESH),
      setInterval(() => this._renewToken(), TOKEN_REFRESH),
    ];
  }

  _stop() {
    this._running = false;
    this._run = (this._run || 0) + 1;
    (this._timers || []).forEach(clearInterval);
    if (this._resize) this._resize.disconnect();
    if (this._map) this._map.remove();
    this._map = null;
    this._mapStarting = false;
    this._carPins = [];
    this._tripPins = [];
  }

  _render() {
    if (!this._root) this._root = this.attachShadow({ mode: "open" });
    this._ui = {
      cars: el("div", { className: "cars" }),
      ranges: el("div", { className: "range" }),
      map: el("div", { className: "map" }),
      status: el("div", { className: "status", role: "status" }),
      list: el("div", { className: "list" }),
    };
    const ui = this._ui;
    const card = el("ha-card", {},
      el("div", { className: "bar" }, ui.cars, el("span", { className: "spacer" }), ui.ranges),
      el("div", { className: "body" }, el("div", { className: "mapwrap" }, ui.map, ui.status), ui.list));
    if (this._config.height) card.style.height = `${Number(this._config.height)}px`;
    this._root.replaceChildren(
      el("link", { rel: "stylesheet", href: `${VENDOR}maplibre-gl.css` }), el("style", { textContent: CSS }), card);
    this._resize = new ResizeObserver(() => {
      card.classList.toggle("narrow", this.clientWidth < 700);
    });
    this._resize.observe(this);
  }

  async _load(fit) {
    const run = this._run;
    const request = (this._request = (this._request || 0) + 1);
    const current = () => run === this._run && request === this._request;
    this._drawRanges();
    if (fit) this._ui.status.textContent = this._t.loading;
    let data;
    try {
      data = await this._hass.callWS({ type: "connectedcars_io/trips_map", days: this._days });
    } catch (err) {
      if (current()) this._ui.status.textContent = this._t.error;
      return;
    }
    if (!current()) return;
    this._token = data.tile_token;
    const cars = this._config.cars || {};
    data.vehicles.forEach((vehicle, i) => {
      const own = cars[vehicle.entity_id] || {};
      vehicle.color = /^#[0-9a-f]{6}$/i.test(own.color || "") ? own.color : COLORS[i % COLORS.length];
      vehicle.name = own.name || vehicle.name;
    });
    this._data = data;
    this._trips = data.vehicles
      .flatMap((vehicle) => vehicle.trips.filter((trip) => !(trip.km < MIN_KM)).map((trip) => ({ ...trip, vehicle, key: `${vehicle.entity_id}|${trip.start}` })))
      .sort((a, b) => (a.start < b.start ? 1 : -1));
    if (!this._trips.some((trip) => trip.key === this._selected)) this._selected = null;
    this._ui.status.textContent = data.vehicles.some((v) => v.failed) ? this._t.partial
      : data.vehicles.some((v) => v.truncated) ? this._t.truncated
      : this._trips.length ? "" : this._t.none;
    this._drawControls();
    if (this._map) {
      this._drawTrips();
      this._drawCars();
      if (fit) this._fitAll();
    } else {
      this._startMap();
    }
  }

  get _visible() {
    return this._trips.filter((trip) => !this._hidden.has(trip.vehicle.entity_id));
  }

  // --- controls --------------------------------------------------------------
  _drawRanges() {
    const ranges = RANGES.includes(this._days) ? RANGES : [...RANGES, this._days].sort((a, b) => a - b);
    this._ui.ranges.replaceChildren(...ranges.map((days) => {
      const button = el("button", { textContent: days === 1 ? this._t.day : `${days} ${this._t.days}` });
      button.setAttribute("aria-pressed", String(days === this._days));
      button.addEventListener("click", () => {
        this._days = days;
        this._selected = null;
        this._load(true);
      });
      return button;
    }));
  }

  _drawControls() {
    const number = (value, digits = 1) => value.toLocaleString(this._lang, { maximumFractionDigits: digits });
    this._ui.cars.replaceChildren(...this._data.vehicles.map((vehicle) => {
      const km = vehicle.trips.reduce((sum, trip) => sum + (trip.km || 0), 0);
      const dot = el("span", { className: "dot" });
      dot.style.background = vehicle.color;
      const button = el("button", { className: "car" }, dot, `${vehicle.name} · ${number(km, 0)} km`);
      button.style.setProperty("--c", vehicle.color);
      button.setAttribute("aria-pressed", String(!this._hidden.has(vehicle.entity_id)));
      button.addEventListener("click", () => {
        if (!this._hidden.delete(vehicle.entity_id)) this._hidden.add(vehicle.entity_id);
        this._selected = null;
        this._drawControls();
        this._drawTrips();
        this._drawCars();
        this._fitAll();
      });
      return button;
    }));

    const timeZone = (this._hass.config && this._hass.config.time_zone) || undefined;
    const time = (iso, options) => new Date(iso).toLocaleString(this._lang, { ...options, timeZone });
    this._ui.list.replaceChildren(...this._visible.map((trip) => {
      const harsh = trip.events.filter((event) => event.severity === "high").length;
      const facts = [
        trip.km != null && `${number(trip.km)} km`,
        trip.minutes != null && `${number(trip.minutes, 0)} min`,
        trip.fuel > 0 && `${number(trip.fuel, 2)} ${this._t.fuel}`,
        trip.kwh > 0 && `${number(trip.kwh)} kWh`,
        harsh > 0 && `${harsh} ${this._t.harsh}`,
      ].filter(Boolean).join(" · ");
      const button = el("button", { className: "trip" },
        el("b", { textContent: `${time(trip.start, { weekday: "short", day: "numeric", month: "numeric", hour: "2-digit", minute: "2-digit" })} · ${trip.vehicle.name}` }),
        el("div", { textContent: facts }),
        el("div", { textContent: `${trip.from || this._t.unknown} → ${trip.to || this._t.unknown}` }));
      button.style.setProperty("--c", trip.vehicle.color);
      button.setAttribute("aria-pressed", String(trip.key === this._selected));
      button.dataset.key = trip.key;
      button.addEventListener("click", () => this._select(trip.key === this._selected ? null : trip.key));
      return button;
    }));
  }

  _select(key, scroll) {
    this._selected = key;
    this._ui.list.querySelectorAll(".trip").forEach((button) => {
      const on = button.dataset.key === key;
      button.setAttribute("aria-pressed", String(on));
      if (on && scroll) button.scrollIntoView({ block: "nearest" });
    });
    this._drawTrips();
    const trip = this._trips.find((item) => item.key === key);
    if (trip) this._fit([trip.path]);
    else this._fitAll();
  }

  // --- map -------------------------------------------------------------------
  async _startMap() {
    if (this._mapStarting) return;
    this._mapStarting = true;
    const run = this._run;
    if (!this._token) {
      this._ui.status.textContent = this._t.tiles;
      this._mapStarting = false;
      return;
    }
    try {
      const [lib, style] = await Promise.all([import(`${VENDOR}maplibre-gl.mjs`), this._style()]);
      if (run !== this._run) return;
      this._lib = lib;
      const bounds = this._bounds(this._visible.map((trip) => trip.path)) || this._carBounds();
      this._map = new lib.Map({
        container: this._ui.map, style, dragRotate: false, pitchWithRotate: false, touchPitch: false,
        minZoom: 1, maxZoom: 19, attributionControl: { compact: true },
        cooperativeGestures: this._config.cooperative_gestures === true,
        transformRequest: (url) => this._tileRequest(url),
        ...(bounds ? { bounds, fitBoundsOptions: { padding: 45, maxZoom: 14 } } : { center: [10.5, 56], zoom: 5 }),
      });
    } catch (err) {
      if (run === this._run) this._ui.status.textContent = this._t.webgl;
      this._mapStarting = false;
      return;
    }
    const map = this._map;
    map.touchZoomRotate.disableRotation();
    map.addControl(new this._lib.NavigationControl({ showCompass: false }), "top-left");
    this._popup = new this._lib.Popup({ closeButton: false, closeOnClick: false, offset: 10 });
    map.on("click", (event) => {
      const box = [[event.point.x - 6, event.point.y - 6], [event.point.x + 6, event.point.y + 6]];
      const hit = map.getLayer(`${SOURCE}-line`) && map.queryRenderedFeatures(box, { layers: [`${SOURCE}-line`] })[0];
      if (hit) this._select(hit.properties.key, true);
      else if (this._selected) this._select(null);
    });
    map.on("mousemove", `${SOURCE}-line`, () => { map.getCanvas().style.cursor = "pointer"; });
    map.on("mouseleave", `${SOURCE}-line`, () => { map.getCanvas().style.cursor = ""; });
    // 403 is a lapsed tile token; the source stays dead until the style reloads.
    map.on("error", (event) => {
      if (event.error && event.error.status === 403) this._renewToken(true);
    });
    this._drawTrips();
    this._drawCars();
  }

  _tileRequest(url) {
    const parsed = new URL(url, window.location.href);
    if (parsed.origin === window.location.origin && parsed.pathname.startsWith("/api/map_tiles/")) {
      return { url: parsed.href, headers: { [TOKEN_HEADER]: this._token } };
    }
    return { url: parsed.href };
  }

  async _style() {
    const response = await fetch(this._dark ? "/static/map/dark.json" : "/static/map/light.json");
    if (!response.ok) throw new Error(`style ${response.status}`);
    const style = await response.json();
    const absolute = (url) => (url.startsWith("/") ? window.location.origin + url : url);
    if (typeof style.sprite === "string") style.sprite = absolute(style.sprite);
    else if (Array.isArray(style.sprite)) style.sprite = style.sprite.map((s) => ({ ...s, url: absolute(s.url) }));
    const round = { "line-join": "round", "line-cap": "round" };
    style.sources[SOURCE] = { type: "geojson", data: this._geojson() };
    style.layers.push(
      { id: `${SOURCE}-case`, type: "line", source: SOURCE, layout: round,
        paint: { "line-color": this._dark ? "#0b0f14" : "#ffffff", "line-width": ["+", ["get", "width"], 4], "line-opacity": ["*", ["get", "opacity"], 0.8] } },
      { id: `${SOURCE}-line`, type: "line", source: SOURCE, layout: round,
        paint: { "line-color": ["get", "color"], "line-width": ["get", "width"], "line-opacity": ["get", "opacity"] } });
    return style;
  }

  async _applyStyle(rebuild) {
    const run = this._run;
    try {
      const style = await this._style();
      if (run === this._run && this._map) this._map.setStyle(style, rebuild ? { diff: false } : undefined);
    } catch (err) {
      // The map keeps the style it already shows.
    }
  }

  async _renewToken(refused) {
    if (refused && Date.now() - (this._lastRenew || 0) < 30000) return;
    this._lastRenew = Date.now();
    try {
      const { tile_token: token } = await this._hass.callWS({ type: "connectedcars_io/tile_token" });
      if (!token) return;
      this._token = token;
      if (refused) this._applyStyle(true);
    } catch (err) {
      // Tried again on the next interval.
    }
  }

  _geojson() {
    // The selected trip goes last, so it is drawn on top.
    const trips = [...this._visible].sort((a, b) => (a.key === this._selected) - (b.key === this._selected));
    return {
      type: "FeatureCollection",
      features: trips.map((trip) => ({
        type: "Feature",
        properties: {
          key: trip.key, color: trip.vehicle.color,
          width: trip.key === this._selected ? 6 : 4,
          opacity: !this._selected || trip.key === this._selected ? 1 : 0.25,
        },
        geometry: { type: "LineString", coordinates: trip.path.map(([lat, lon]) => [lon, lat]) },
      })),
    };
  }

  _drawTrips() {
    if (!this._map) return;
    const source = this._map.getSource(SOURCE);
    if (source) source.setData(this._geojson());
    else this._map.once("load", () => this._map && this._map.getSource(SOURCE).setData(this._geojson()));
    (this._tripPins || []).forEach((pin) => pin.remove());
    this._tripPins = [];
    this._popup.remove();
    const trip = this._trips.find((item) => item.key === this._selected);
    if (!trip) return;
    const pin = (className, color, at) => {
      const node = el("div", { className });
      node.style.setProperty("--c", color);
      this._tripPins.push(new this._lib.Marker({ element: node }).setLngLat(at).addTo(this._map));
      return node;
    };
    const lngLat = ([lat, lon]) => [lon, lat];
    pin("end", "#3ddc8a", lngLat(trip.path[0]));
    pin("end", "#ff5a4f", lngLat(trip.path[trip.path.length - 1]));
    trip.events.filter((event) => event.severity !== "low").forEach((event) => {
      const at = [event.lon, event.lat];
      const node = pin("event", SEVERITY[event.severity] || SEVERITY.low, at);
      const label = `${this._t[event.kind] || event.kind} (${this._t[event.severity] || event.severity})` +
        (event.g != null ? ` · ${event.g} g` : "");
      node.title = label;
      node.addEventListener("mouseenter", () => this._popup.setLngLat(at).setText(label).addTo(this._map));
      node.addEventListener("mouseleave", () => this._popup.remove());
    });
  }

  _carPosition(vehicle) {
    const state = this._hass.states[vehicle.entity_id];
    const { latitude, longitude } = (state && state.attributes) || {};
    return Number.isFinite(latitude) && Number.isFinite(longitude) ? [longitude, latitude] : null;
  }

  _drawCars() {
    if (!this._map) return;
    (this._carPins || []).forEach((pin) => pin.remove());
    this._carPins = [];
    const placed = [];
    this._data.vehicles.filter((v) => !this._hidden.has(v.entity_id)).forEach((vehicle) => {
      const at = this._carPosition(vehicle);
      if (!at) return;
      // Cars parked together would hide each other's label, so stack them.
      const stacked = placed.filter((p) => Math.abs(p[0] - at[0]) < 0.0015 && Math.abs(p[1] - at[1]) < 0.0015).length;
      placed.push(at);
      const node = el("div", { className: "pin", textContent: vehicle.name });
      node.style.setProperty("--c", vehicle.color);
      node.addEventListener("click", (event) => {
        event.stopPropagation();
        this._map.flyTo({ center: at, zoom: Math.max(this._map.getZoom(), 14) });
      });
      this._carPins.push(new this._lib.Marker({ element: node, anchor: "bottom", offset: [0, -8 - stacked * 28] })
        .setLngLat(at).addTo(this._map));
    });
  }

  _bounds(paths) {
    let [w, s, e, n] = [Infinity, Infinity, -Infinity, -Infinity];
    paths.forEach((path) => path.forEach(([lat, lon]) => {
      w = Math.min(w, lon); e = Math.max(e, lon); s = Math.min(s, lat); n = Math.max(n, lat);
    }));
    return w === Infinity ? null : [[w, s], [e, n]];
  }

  _carBounds() {
    const at = this._data.vehicles.map((v) => this._carPosition(v)).filter(Boolean);
    return at.length ? this._bounds([at.map(([lon, lat]) => [lat, lon])]) : null;
  }

  _fit(paths) {
    const bounds = this._bounds(paths);
    if (this._map && bounds) this._map.fitBounds(bounds, { padding: 45, maxZoom: 15, duration: 600 });
  }

  _fitAll() {
    this._fit(this._visible.map((trip) => trip.path));
  }
}

if (!customElements.get("connectedcars-trip-map")) {
  customElements.define("connectedcars-trip-map", ConnectedCarsTripMap);
  window.customCards = window.customCards || [];
  window.customCards.push({
    type: "connectedcars-trip-map",
    name: "Connectedcars.io turkort",
    description: "Bilernes ture tegnet efter de rigtige GPS-ruter",
  });
}
