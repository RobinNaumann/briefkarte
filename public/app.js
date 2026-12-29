/* global L */
import { SketchTiles, SketchLabels, checkTiles } from './map/sketch.js';

const state = {
  letters: [],
  // from/to are day numbers (days since 1970); null means unbounded.
  filters: { q: '', status: 'all', direction: 'all', friend: '', from: null, to: null },
  selectedId: null, // the focused letter
  editingId: null,
};

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const COLORS = { in_transit: '#ff7a59', delivered: '#2bb39a' };

// Small line icons (inherit currentColor).
const svg = (body) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
const ICONS = {
  sent: svg('<path d="M7 17L17 7M9 7h8v8" />'),
  received: svg('<path d="M17 7L7 17M15 17H7V9" />'),
  envelope: svg('<rect x="3" y="5" width="18" height="14" rx="2" /><path d="M3 7l9 6 9-6" />'),
  mailOpen: svg('<path d="M21.2 8.4c.5.38.8.97.8 1.6v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V10a2 2 0 0 1 .8-1.6l8-6a2 2 0 0 1 2.4 0l8 6Z" /><path d="m22 10-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 10" />'),
  mailSend: svg('<path d="M12 18H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v7.5" /><path d="M3 6l9 6 9-6" /><path d="M15 18h6M18 15l3 3-3 3" />'),
  refresh: svg('<path d="M20 11a8 8 0 0 0-14.6-4.5M4 4v3h3M4 13a8 8 0 0 0 14.6 4.5M20 20v-3h-3" />'),
  edit: svg('<path d="M4 20h4L19 9l-4-4L4 16v4zM13.5 6.5l4 4" />'),
  trash: svg('<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3" />'),
};

const iconButton = (action, id, label, icon, extra = '') =>
  `<button class="btn icon-action${extra}" data-action="${action}" data-id="${id}" aria-label="${label}" title="${label}">${icon}</button>`;
const directionIcon = (l) => (l.direction === 'sent' ? ICONS.sent : ICONS.received);

// ------------------------------------------------------------------ helpers

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const dateFmt = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
const dateTimeFmt = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const fmtDate = (d) => (d ? dateFmt.format(new Date(d)) : '—');
const fmtDateTime = (d) => (d ? dateTimeFmt.format(new Date(d)) : '—');

const friendOf = (l) => (l.direction === 'sent' ? l.recipientName : l.senderName) || 'Someone';
const keyOf = (name) => (name ?? '').trim().toLowerCase();
// Same address, ignoring case and line breaks.
const sameAddress = (a, b) => keyOf(a).replace(/\s+/g, ' ') === keyOf(b).replace(/\s+/g, ' ');

const DAY_MS = 86_400_000;
const dayNum = (iso) => Math.round(Date.parse(`${iso}T00:00:00Z`) / DAY_MS);
const isoOfDay = (n) => new Date(n * DAY_MS).toISOString().slice(0, 10);
const isTransit = (l) => l.status !== 'delivered';
const statusClass = (l) => (isTransit(l) ? 'transit' : 'delivered');
const statusLabel = (l) => (isTransit(l) ? 'On the way' : 'Arrived');

function recipientPlace(l) {
  const lines = (l.recipientAddress || '').split('\n').map((s) => s.trim()).filter(Boolean);
  // "12345 Berlin" → "Berlin"
  const cityLine = lines.length > 1 ? lines.at(-2) : lines.at(-1);
  return cityLine ? cityLine.replace(/^(?:[A-Z]{1,2}-)?\d{4,6}(?:-\d{3})?\s+/, '') : '';
}

function toast(message, isError = false) {
  const el = $('#toast');
  el.textContent = message;
  el.className = `toast${isError ? ' error' : ''}`;
  el.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (el.hidden = true), 3500);
}

async function api(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 204) return null;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

async function loadLetters() {
  state.letters = await api('GET', '/api/letters');
  state.letters.sort((a, b) => (b.dateSent || '').localeCompare(a.dateSent || ''));
  render();
}

// The server gives every letter to the same friend and address the same label; do the same here.
function shareLabel(letter) {
  if (!letter.recipientName || !letter.recipientAddress) return;
  for (const l of state.letters) {
    if (keyOf(l.recipientName) === keyOf(letter.recipientName) && sameAddress(l.recipientAddress, letter.recipientAddress)) {
      l.recipientAddressLabel = letter.recipientAddressLabel;
    }
  }
}

function upsert(letter) {
  const i = state.letters.findIndex((l) => l.id === letter.id);
  if (i >= 0) state.letters[i] = letter;
  else state.letters.unshift(letter);
  state.letters.sort((a, b) => (b.dateSent || '').localeCompare(a.dateSent || ''));
}

// ------------------------------------------------------------------ map

// The map is about towns and cities, not streets, so zoom stops at region level.
// North and south the map ends where the Web Mercator world ends (±85.05°);
// east and west it wraps around forever.
const map = L.map('map', {
  zoomControl: false,
  worldCopyJump: true,
  minZoom: 2,
  maxZoom: 10,
  maxBounds: L.latLngBounds([-85.0511, -1e5], [85.0511, 1e5]),
  maxBoundsViscosity: 1,
}).setView([50.5, 10], 5);
L.control.zoom({ position: 'topright' }).addTo(map);

// Never zoom out so far that the world is shorter than the map, or there
// would be empty space above and below it.
function fitMinZoom() {
  const fits = Math.ceil(Math.log2(map.getSize().y / 256));
  map.setMinZoom(Math.max(2, fits));
}
fitMinZoom();
map.on('resize', fitMinZoom);

// Our own hand-drawn renderer for OpenStreetMap vector tiles (see map/sketch.js).
const baseTiles = new SketchTiles().addTo(map);
new SketchLabels(baseTiles).addTo(map);
checkTiles().catch(() => {
  // If the vector tiles can't be reached, a plain map beats no map.
  map.removeLayer(baseTiles);
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
  }).addTo(map);
  toast('Hand-drawn map unavailable, showing the plain map', true);
});

// On phones the map is too small for a popup, so letter details open in a
// bottom sheet instead.
const mobileQuery = matchMedia('(max-width: 760px)');
const isMobile = () => mobileQuery.matches;

const layers = new Map(); // letter id → { group, pin }
let didInitialFit = false;

// A gentle curve between two points looks more like a paper plane than a ruler.
function arc(a, b, bend = 0.2, steps = 32) {
  const [lat1, lng1] = a;
  const [lat2, lng2] = b;
  const cLat = (lat1 + lat2) / 2 - (lng2 - lng1) * bend;
  const cLng = (lng1 + lng2) / 2 + (lat2 - lat1) * bend;
  const pts = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const u = 1 - t;
    pts.push([u * u * lat1 + 2 * u * t * cLat + t * t * lat2, u * u * lng1 + 2 * u * t * cLng + t * t * lng2]);
  }
  return pts;
}

function arcPath(points) {
  const out = [];
  for (let i = 1; i < points.length; i++) {
    const seg = arc(points[i - 1], points[i]);
    out.push(...(i === 1 ? seg : seg.slice(1)));
  }
  return out;
}

const ll = (g) => (g ? [g.lat, g.lon] : null);

function pinIcon(letter) {
  return L.divIcon({
    className: '',
    html: `<div class="pin ${statusClass(letter)}"><span>${directionIcon(letter)}</span></div>`,
    iconSize: [34, 34],
    iconAnchor: [17, 40],
    popupAnchor: [0, -38],
  });
}

const travellerIcon = L.divIcon({
  className: '',
  html: `<div class="traveller">${ICONS.envelope}</div>`,
  iconSize: [24, 24],
  iconAnchor: [12, 12],
});

// A link that opens a place in OpenStreetMap. Searching by the address text
// (rather than our geocoded point) shows OSM's own match for it.
function osmLink(query, text = query) {
  const url = `https://www.openstreetmap.org/search?query=${encodeURIComponent(query)}`;
  return `<a class="osm-link" href="${url}" target="_blank" rel="noopener noreferrer" title="Open in OpenStreetMap">${esc(text)}</a>`;
}

// A link to DHL's public tracking page for this shipment.
function dhlLink(code) {
  const url = `https://www.dhl.de/en/privatkunden/pakete-empfangen/verfolgen.html?piececode=${encodeURIComponent(code)}`;
  return `<a class="dhl-link" href="${url}" target="_blank" rel="noopener noreferrer" title="Open on dhl.de"><code>${esc(code)}</code></a>`;
}

function popupHtml(l) {
  const t = l.tracking;
  const events = t?.events?.length
    ? `<details><summary>Tracking history (${t.events.length})</summary><ul class="timeline">${[...t.events]
        .reverse()
        .map((e) => `<li><time>${fmtDateTime(e.date)}</time>${esc(e.status)}</li>`)
        .join('')}</ul></details>`
    : '';
  const missing = [!l.geo?.from && 'the sender city', !l.geo?.to && 'the recipient address'].filter(Boolean);
  const from = [l.senderCity, l.senderCountry].filter(Boolean).join(', ');
  const address = (l.recipientAddress || '').split('\n').map((s) => s.trim()).filter(Boolean).join(', ');
  return `
    <div class="popup">
      <header>
        <h3>${esc(l.name)}</h3>
        <span class="badge ${statusClass(l)}">${statusLabel(l)}</span>
      </header>
      ${l.description ? `<p class="desc">${esc(l.description)}</p>` : ''}
      <dl class="route">
        <dt>From</dt><dd>${esc(l.senderName || '?')}${from ? `<br>${osmLink(from)}` : ''}</dd>
        <dt>To</dt><dd>${esc(l.recipientName || '?')}${l.recipientAddressLabel ? ` <span class="addr-label">${esc(l.recipientAddressLabel)}</span>` : ''}${address ? `<br>${osmLink(address)}` : ''}</dd>
        <dt>Sent</dt><dd>${fmtDate(l.dateSent)}</dd>
        ${l.trackingNumber ? `<dt>DHL</dt><dd>${dhlLink(l.trackingNumber)}</dd>` : ''}
      </dl>
      ${t?.statusText ? `<p class="small">${esc(t.statusText)}</p>` : ''}
      ${t && t.found === false ? `<p class="small">${esc(t.message)}</p>` : ''}
      ${t?.error ? `<p class="warn">${esc(t.error)}</p>` : ''}
      ${missing.length ? `<p class="warn">Couldn't find ${missing.join(' or ')} on the map.</p>` : ''}
      ${events}
      <div class="buttons">
        ${isTransit(l)
          ? iconButton('toggle-status', l.id, 'On the way. Mark arrived', ICONS.mailSend, ' status transit')
          : iconButton('toggle-status', l.id, 'Arrived. Mark on the way', ICONS.mailOpen, ' status delivered')}
        ${l.trackingNumber ? iconButton('refresh', l.id, 'Ask DHL for updates', ICONS.refresh) : ''}
        <span class="spacer"></span>
        ${iconButton('edit', l.id, 'Edit', ICONS.edit, ' btn-ghost')}
        ${iconButton('delete', l.id, 'Delete', ICONS.trash, ' btn-ghost btn-danger')}
      </div>
    </div>`;
}

function drawLetter(l) {
  const group = L.featureGroup();
  const color = COLORS[isTransit(l) ? 'in_transit' : 'delivered'];
  const from = ll(l.geo?.from);
  const to = ll(l.geo?.to);
  const stops = (l.tracking?.stops ?? []).filter((s) => s.geo);
  const travelled = [from, ...stops.map((s) => ll(s.geo))].filter(Boolean);
  let pin = null;

  if (from) {
    L.circleMarker(from, { radius: 6, color: 'white', weight: 2, fillColor: color, fillOpacity: 1, bubblingMouseEvents: false })
      .bindTooltip(`From ${l.senderCity || 'here'}`)
      .addTo(group);
  }

  for (const s of stops) {
    L.circleMarker(ll(s.geo), { radius: 5, color, weight: 2, fillColor: 'white', fillOpacity: 1, bubblingMouseEvents: false })
      .bindTooltip(`${s.kind ?? 'Stop'} ${s.city} · ${fmtDateTime(s.date)}`)
      .addTo(group);
  }

  const line = { color, weight: 4, opacity: 0.9, bubblingMouseEvents: false, className: 'route' };
  if (isTransit(l)) {
    if (travelled.length > 1) L.polyline(arcPath(travelled), line).addTo(group);
    const here = travelled.at(-1);
    if (here && to) L.polyline(arcPath([here, to]), { ...line, weight: 3, opacity: 1, dashArray: '2 10', lineCap: 'round' }).addTo(group);
    if (here && stops.length) L.marker(here, { icon: travellerIcon, interactive: false }).addTo(group);
  } else {
    const all = [...travelled, to].filter(Boolean);
    if (all.length > 1) L.polyline(arcPath(all), line).addTo(group);
  }

  const pinAt = to ?? travelled.at(-1);
  if (pinAt) {
    pin = L.marker(pinAt, { icon: pinIcon(l) }).addTo(group);
    if (!isMobile()) {
      pin.bindPopup(popupHtml(l), { maxWidth: 340, autoPanPadding: [20, 20] });
      pin.on('popupopen', () => state.selectedId !== l.id && select(l.id, { fly: false }));
    }
  }

  // Clicking anywhere on a route (or the pin, on phones) focuses that letter.
  group.on('click', (e) => {
    if (e.layer === pin && pin.getPopup()) return; // the pin opens its own popup
    select(l.id, { fly: false });
    showDetails(l.id);
  });
  return { group, pin };
}

function renderMap() {
  for (const { group } of layers.values()) group.remove();
  layers.clear();
  for (const l of visibleLetters()) {
    const layer = drawLetter(l);
    layer.group.addTo(map);
    layers.set(l.id, layer);
  }
  if (state.selectedId && !layers.has(state.selectedId)) {
    state.selectedId = null;
    closeDetails();
  }
  applyFocus();
  if (!didInitialFit && layers.size) {
    fitVisible();
    didInitialFit = true;
  }
}

function fitVisible() {
  if (!layers.size) return;
  const bounds = L.featureGroup([...layers.values()].map((x) => x.group)).getBounds();
  if (bounds.isValid()) map.flyToBounds(bounds, { padding: [60, 60], maxZoom: 8, duration: 0.6 });
}

// With a letter focused, every other route fades into the background.
function applyFocus() {
  const id = state.selectedId;
  for (const [lid, { group, pin }] of layers) {
    const focused = lid === id;
    const dimmed = Boolean(id) && !focused;
    group.eachLayer((layer) => {
      const el = layer.getElement?.();
      el?.classList.toggle('dimmed', dimmed);
      el?.classList.toggle('focused', focused);
    });
    pin?.setZIndexOffset(focused ? 1000 : 0);
    if (focused) group.bringToFront();
  }
  $$('.letter-card').forEach((c) => c.classList.toggle('selected', c.dataset.id === id));
  const letter = id && state.letters.find((l) => l.id === id);
  $('#focus-bar').hidden = !letter;
  if (letter) $('#focus-name').textContent = letter.name;
}

function flyToLetter(id, openPopup) {
  const layer = layers.get(id);
  if (!layer) return;
  const bounds = layer.group.getBounds();
  if (!bounds.isValid()) return;
  // Open the popup once the flight has landed; opening it mid-flight would
  // interrupt the animation and strand the map between zoom levels.
  if (openPopup) map.once('moveend', () => showDetails(id));
  map.flyToBounds(bounds, { padding: [80, 80], maxZoom: 9, duration: 0.8 });
}

function showDetails(id) {
  if (!isMobile()) {
    layers.get(id)?.pin?.openPopup();
    return;
  }
  const letter = state.letters.find((l) => l.id === id);
  if (!letter) return;
  $('#sheet-body').innerHTML = popupHtml(letter);
  $('#sheet-body').scrollTop = 0;
  $('#letter-sheet').hidden = false;
}

function closeDetails() {
  map.closePopup();
  $('#letter-sheet').hidden = true;
}

$('#close-sheet').addEventListener('click', () => clearFocus());

// Popups and the sheet are wired up when routes are drawn, so redraw when
// the layout switches between phone and desktop.
mobileQuery.addEventListener('change', () => {
  closeDetails();
  renderMap();
});

// ------------------------------------------------------------------ sidebar

function matchesFilters(l) {
  const f = state.filters;
  if (f.status !== 'all' && (f.status === 'delivered') === isTransit(l)) return false;
  if (f.direction !== 'all' && l.direction !== f.direction) return false;
  if (f.friend && keyOf(friendOf(l)) !== f.friend) return false;
  if (f.from !== null || f.to !== null) {
    if (!l.dateSent) return false;
    const day = dayNum(l.dateSent);
    if ((f.from !== null && day < f.from) || (f.to !== null && day > f.to)) return false;
  }
  if (f.q) {
    const haystack = [l.name, l.description, l.senderName, l.senderCity, l.senderCountry, l.recipientName, l.recipientAddress, l.recipientAddressLabel, l.trackingNumber]
      .join(' ')
      .toLowerCase();
    return f.q.toLowerCase().split(/\s+/).every((word) => haystack.includes(word));
  }
  return true;
}

const visibleLetters = () => state.letters.filter(matchesFilters);
const isFiltered = () => {
  const f = state.filters;
  return Boolean(f.q || f.friend || f.status !== 'all' || f.direction !== 'all' || f.from !== null || f.to !== null);
};

function renderFilters() {
  const f = state.filters;
  $$('#status-filter button').forEach((b) => b.classList.toggle('active', b.dataset.filter === f.status));
  $('#direction-filter').value = f.direction;
  if ($('#search').value !== f.q) $('#search').value = f.q;

  const friends = new Map();
  for (const l of state.letters) friends.set(keyOf(friendOf(l)), friendOf(l));
  const options = [...friends].sort((a, b) => a[1].localeCompare(b[1]));
  $('#friend-filter').innerHTML =
    '<option value="">All friends</option>' + options.map(([k, name]) => `<option value="${esc(k)}">${esc(name)}</option>`).join('');
  $('#friend-filter').value = friends.has(f.friend) ? f.friend : '';

  renderDateRange();
  const active = [f.status !== 'all', f.direction !== 'all', f.friend, f.from !== null || f.to !== null].filter(Boolean).length;
  $('#filter-badge').hidden = !active;
  $('#filter-badge').textContent = active;
  $('#filter-summary').hidden = !isFiltered();
  const n = visibleLetters().length;
  $('#filter-count').textContent = `${n} of ${state.letters.length} ${state.letters.length === 1 ? 'letter' : 'letters'}`;
}

// The slider spans the earliest to the latest letter.
function dateBounds() {
  const days = state.letters.filter((l) => l.dateSent).map((l) => dayNum(l.dateSent));
  return days.length ? { min: Math.min(...days), max: Math.max(...days) } : null;
}

function renderDateRange() {
  const bounds = dateBounds();
  const box = $('#date-range');
  box.hidden = !bounds || bounds.min === bounds.max;
  if (box.hidden) return;
  const { min, max } = bounds;
  const f = state.filters;
  const from = Math.max(min, Math.min(f.from ?? min, max));
  const to = Math.min(max, Math.max(f.to ?? max, min));
  for (const [input, value] of [[$('#date-from'), from], [$('#date-to'), to]]) {
    input.min = min;
    input.max = max;
    if (Number(input.value) !== value) input.value = value;
  }
  // The track is inset by half a thumb, so it spans exactly the thumbs' travel.
  const pct = (v) => ((v - min) / (max - min)) * 100;
  const fill = $('#range-fill');
  fill.style.left = `${pct(from)}%`;
  fill.style.right = `${100 - pct(to)}%`;
  $('#date-from-label').textContent = fmtDate(isoOfDay(from));
  $('#date-to-label').textContent = fmtDate(isoOfDay(to));
}

function setFilters(patch, { fit = true } = {}) {
  Object.assign(state.filters, patch);
  renderFilters();
  renderList();
  renderMap();
  if (fit) fitVisible();
}

// ------------------------------------------------------------------ refresh

const trackable = () => state.letters.filter((l) => isTransit(l) && l.trackingNumber);

function timeAgo(iso) {
  const min = Math.round((Date.now() - new Date(iso)) / 60000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min} min ago`;
  const h = Math.round(min / 60);
  if (h < 24) return `${h} h ago`;
  return fmtDate(iso);
}

function renderRefresh() {
  const due = trackable();
  const checked = due.map((l) => l.tracking?.checkedAt).filter(Boolean).sort();
  const btn = $('#refresh-all');
  if (!btn.classList.contains('busy')) btn.disabled = !due.length;
  btn.title = due.length
    ? `Ask DHL about ${due.length} ${due.length === 1 ? 'letter' : 'letters'} on the way`
    : 'No letters on the way with a tracking number';
  // While a refresh runs, the label shows its progress instead.
  if (btn.classList.contains('busy')) return;
  $('#last-checked').title = '';
  // Show the oldest check, since that's how stale the picture can be.
  $('#last-checked').textContent = !due.length
    ? 'Nothing to track'
    : checked.length
      ? `Checked ${timeAgo(checked[0])}`
      : 'Not checked yet';
}

$('#refresh-all').addEventListener('click', async () => {
  const btn = $('#refresh-all');
  const count = trackable().length;
  btn.disabled = true;
  btn.classList.add('busy');
  btn.textContent = 'Asking DHL…';
  showProgress({ done: 0, total: count, failed: 0, current: null });
  // The server works through the letters one by one; check how far it is.
  const poll = setInterval(async () => {
    try {
      const p = await api('GET', '/api/refresh');
      if (p.running) showProgress(p);
    } catch {
      // A missed update is fine, the next one will catch up.
    }
  }, 600);
  try {
    const { checked, failed, letters } = await api('POST', '/api/refresh');
    clearInterval(poll);
    state.letters = letters.sort((a, b) => (b.dateSent || '').localeCompare(a.dateSent || ''));
    closeDetails();
    render();
    toast(failed ? `${failed} of ${checked} couldn't be checked` : `Checked ${checked} ${checked === 1 ? 'letter' : 'letters'}`, failed > 0);
  } catch (err) {
    toast(err.message, true);
  } finally {
    clearInterval(poll);
    btn.classList.remove('busy');
    btn.textContent = 'Refresh tracking';
    renderRefresh();
  }
});

function showProgress({ done, total, failed, current }) {
  const el = $('#last-checked');
  const step = Math.min(done + 1, total);
  el.textContent = current
    ? `Checking ${step} of ${total}: ${current}…`
    : done >= total && total
      ? `Saving ${total} ${total === 1 ? 'result' : 'results'}…`
      : `Checking ${total} ${total === 1 ? 'letter' : 'letters'}…`;
  el.title = el.textContent + (failed ? ` (${failed} failed so far)` : '');
  $('#refresh-all').textContent = `Asking DHL… ${done}/${total}`;
}

function renderStats() {
  const transit = state.letters.filter(isTransit).length;
  const delivered = state.letters.length - transit;
  const friends = new Set(state.letters.map((l) => friendOf(l).toLowerCase())).size;
  $('#stats').innerHTML = `
    <div class="stat transit"><b>${transit}</b><span>on the way</span></div>
    <div class="stat delivered"><b>${delivered}</b><span>arrived</span></div>
    <div class="stat"><b>${friends}</b><span>${friends === 1 ? 'friend' : 'friends'}</span></div>`;
}

function renderList() {
  const list = $('#letter-list');
  const letters = visibleLetters();
  if (!letters.length) {
    list.innerHTML = `<li class="empty"><span class="big">${ICONS.envelope}</span>${
      state.letters.length ? 'No letters match.' : 'No letters yet.<br>Write one!'
    }</li>`;
    return;
  }
  list.innerHTML = letters
    .map((l) => {
      const where = l.direction === 'sent'
        ? `to ${esc(l.recipientName || '?')}${recipientPlace(l) ? ` · ${esc(recipientPlace(l))}` : ''}`
        : `from ${esc(l.senderName || '?')}${l.senderCity ? ` · ${esc(l.senderCity)}` : ''}`;
      return `
        <li class="letter-card ${statusClass(l)}${l.id === state.selectedId ? ' selected' : ''}" data-id="${l.id}">
          <div class="card-icon" title="${l.direction === 'sent' ? 'Sent' : 'Received'}">${directionIcon(l)}</div>
          <div class="card-body">
            <h3>${esc(l.name)}</h3>
            <div class="meta">${where}</div>
          </div>
          <div class="card-side">
            <span class="badge ${statusClass(l)}">${statusLabel(l)}</span>
            <span class="meta">${fmtDate(l.dateSent)}</span>
          </div>
        </li>`;
    })
    .join('');
}

function select(id, { fly = true, popup = fly } = {}) {
  state.selectedId = id;
  applyFocus();
  if (fly) flyToLetter(id, popup);
}

function clearFocus() {
  if (!state.selectedId) return;
  state.selectedId = null;
  closeDetails();
  applyFocus();
}

// ------------------------------------------------------------------ contacts

function hue(name) {
  let h = 0;
  for (const c of name) h = (h * 31 + c.charCodeAt(0)) % 360;
  return h;
}

function renderContacts() {
  const friends = new Map();
  for (const l of state.letters) {
    const name = friendOf(l);
    const key = name.trim().toLowerCase();
    if (!friends.has(key)) friends.set(key, { name, sent: [], received: [], addresses: [] });
    const f = friends.get(key);
    // Letters are sorted newest first, so the first label seen is the latest one.
    const addAddress = (text, label = '') => {
      const known = f.addresses.find((a) => sameAddress(a.text, text));
      if (!known) f.addresses.push({ text, label });
      else if (!known.label) known.label = label;
    };
    if (l.direction === 'sent') {
      f.sent.push(l);
      if (l.recipientAddress) addAddress(l.recipientAddress.trim(), l.recipientAddressLabel);
    } else {
      f.received.push(l);
      const from = [l.senderCity, l.senderCountry].filter(Boolean).join(', ');
      if (from) addAddress(from);
    }
  }

  const el = $('#contacts');
  if (!friends.size) {
    el.innerHTML = `<div class="empty"><span class="big">${ICONS.envelope}</span>Your friends will show up here once you add letters.</div>`;
    return;
  }

  const sorted = [...friends.values()].sort((a, b) => b.sent.length + b.received.length - (a.sent.length + a.received.length));
  el.innerHTML = sorted
    .map((f) => {
      const h = hue(f.name.toLowerCase());
      const initials = f.name.split(/\s+/).map((w) => w[0]).join('').slice(0, 2).toUpperCase();
      const history = [...f.sent, ...f.received]
        .sort((a, b) => (b.dateSent || '').localeCompare(a.dateSent || ''))
        .map((l) => `
          <li data-id="${l.id}" title="Show on map">
            <time>${fmtDate(l.dateSent)}</time>
            <span class="dir" title="${l.direction === 'sent' ? 'Sent' : 'Received'}">${directionIcon(l)}</span>
            <span class="title">${esc(l.name)}</span>
            <i class="dot ${statusClass(l)}" title="${statusLabel(l)}"></i>
          </li>`)
        .join('');
      return `
        <article class="friend">
          <header>
            <div class="avatar" style="background:hsl(${h} 80% 88%)">${esc(initials)}</div>
            <div class="friend-title">
              <h3>${esc(f.name)}</h3>
              <div class="meta">${f.sent.length} sent · ${f.received.length} received</div>
            </div>
            <button class="btn btn-small" data-friend="${esc(keyOf(f.name))}">Show on map</button>
          </header>
          ${f.addresses.length ? `<h4>Addresses</h4><ul class="addresses">${f.addresses.map((a) => `<li>${a.label ? `<b class="addr-label">${esc(a.label)}</b>` : ''}${esc(a.text)}</li>`).join('')}</ul>` : ''}
          <h4>Letters</h4>
          <ul class="history">${history}</ul>
        </article>`;
    })
    .join('');
}

// ------------------------------------------------------------------ views

function render() {
  renderStats();
  renderRefresh();
  renderFilters();
  renderList();
  renderMap();
  renderContacts();
}

function showView(view) {
  $$('.tab').forEach((t) => t.classList.toggle('active', t.dataset.view === view));
  $$('.view').forEach((v) => v.classList.toggle('active', v.id === `view-${view}`));
  if (view === 'map') setTimeout(() => map.invalidateSize(), 0);
}

$$('.tab').forEach((t) => t.addEventListener('click', () => showView(t.dataset.view)));

$('#status-filter').addEventListener('click', (e) => {
  const btn = e.target.closest('button');
  if (btn) setFilters({ status: btn.dataset.filter });
});
$('#direction-filter').addEventListener('change', (e) => setFilters({ direction: e.target.value }));
$('#friend-filter').addEventListener('change', (e) => setFilters({ friend: e.target.value }));

let dateTimer;
function onDateInput(e) {
  const bounds = dateBounds();
  if (!bounds) return;
  let from = Number($('#date-from').value);
  let to = Number($('#date-to').value);
  // Handles can't cross: the one being dragged stops at the other.
  if (from > to) {
    if (e.target.id === 'date-from') from = to;
    else to = from;
    $('#date-from').value = from;
    $('#date-to').value = to;
  }
  setFilters(
    { from: from <= bounds.min ? null : from, to: to >= bounds.max ? null : to },
    { fit: false },
  );
  clearTimeout(dateTimer);
  dateTimer = setTimeout(fitVisible, 500);
}
$('#date-from').addEventListener('input', onDateInput);
$('#date-to').addEventListener('input', onDateInput);

let searchTimer;
$('#search').addEventListener('input', (e) => {
  clearTimeout(searchTimer);
  // Filter as you type, but only move the map once typing pauses.
  setFilters({ q: e.target.value.trim() }, { fit: false });
  searchTimer = setTimeout(fitVisible, 600);
});

// The filters below the search box fold away; remember how the user left them.
const FILTERS_KEY = 'briefkarte.filtersOpen';
function setFiltersOpen(open) {
  $('#filter-panel').hidden = !open;
  $('#filter-toggle').setAttribute('aria-expanded', String(open));
  localStorage.setItem(FILTERS_KEY, open ? '1' : '0');
}
setFiltersOpen(localStorage.getItem(FILTERS_KEY) === '1');
$('#filter-toggle').addEventListener('click', () => setFiltersOpen($('#filter-panel').hidden));

$('#clear-filters').addEventListener('click', () => setFilters({ q: '', status: 'all', direction: 'all', friend: '', from: null, to: null }));

$('#letter-list').addEventListener('click', (e) => {
  const card = e.target.closest('.letter-card');
  if (!card) return;
  // Clicking the focused letter again un-focuses it.
  if (card.dataset.id === state.selectedId) clearFocus();
  else select(card.dataset.id);
});

$('#clear-focus').addEventListener('click', () => {
  clearFocus();
  fitVisible();
});
map.on('click', clearFocus);
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !dialog.open) clearFocus();
});

$('#contacts').addEventListener('click', (e) => {
  const friendBtn = e.target.closest('[data-friend]');
  if (friendBtn) {
    showView('map');
    state.selectedId = null;
    setFilters({ q: '', status: 'all', direction: 'all', friend: friendBtn.dataset.friend, from: null, to: null });
    return;
  }
  const item = e.target.closest('.history li');
  if (!item) return;
  showView('map');
  if (!matchesFilters(state.letters.find((l) => l.id === item.dataset.id))) {
    setFilters({ q: '', status: 'all', direction: 'all', friend: '', from: null, to: null }, { fit: false });
  }
  setTimeout(() => select(item.dataset.id), 50);
});

// Buttons inside map popups
document.addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-action]');
  if (!btn) return;
  const { action, id } = btn.dataset;
  const letter = state.letters.find((l) => l.id === id);
  if (!letter) return;

  try {
    if (action === 'edit') {
      closeDetails();
      openForm(letter);
      return;
    }
    if (action === 'delete') {
      if (!confirm(`Delete "${letter.name}"? This can't be undone.`)) return;
      await api('DELETE', `/api/letters/${id}`);
      state.letters = state.letters.filter((l) => l.id !== id);
      closeDetails();
      render();
      toast('Letter deleted');
      return;
    }
    btn.disabled = true;
    if (action === 'refresh') {
      btn.classList.add('spinning');
      btn.title = 'Asking DHL…';
      upsert(await api('POST', `/api/letters/${id}/refresh`));
      toast('Tracking updated');
    }
    if (action === 'toggle-status') {
      upsert(await api('PUT', `/api/letters/${id}`, { status: isTransit(letter) ? 'delivered' : 'in_transit' }));
      toast(isTransit(letter) ? 'Yay, it arrived!' : 'Back on its way');
    }
    closeDetails();
    render();
    select(id);
  } catch (err) {
    btn.disabled = false;
    btn.classList.remove('spinning');
    btn.title = btn.getAttribute('aria-label');
    toast(err.message, true);
  }
});

// ------------------------------------------------------------------ form

const dialog = $('#letter-dialog');
const DEFAULT_COUNTRY = 'Germany';

// ISO 3166-1 alpha-2 codes; names come from the browser in English, which is
// also what gets stored and sent to the geocoder.
const COUNTRY_CODES = (
  'AD AE AF AG AL AM AO AR AT AU AZ BA BB BD BE BF BG BH BI BJ BN BO BR BS BT BW BY BZ CA CD CF CG CH CI CL CM CN CO CR CU CV CY CZ ' +
  'DE DJ DK DM DO DZ EC EE EG ER ES ET FI FJ FM FR GA GB GD GE GH GM GN GQ GR GT GW GY HK HN HR HT HU ID IE IL IN IQ IR IS IT JM JO JP ' +
  'KE KG KH KI KM KN KP KR KW KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MG MH MK ML MM MN MR MT MU MV MW MX MY MZ NA NE NG NI NL ' +
  'NO NP NR NZ OM PA PE PG PH PK PL PS PT PW PY QA RO RS RU RW SA SB SC SD SE SG SI SK SL SM SN SO SR SS ST SV SY SZ TD TG TH TJ TL TM ' +
  'TN TO TR TT TV TW TZ UA UG US UY UZ VA VC VE VN VU WS XK YE ZA ZM ZW'
).split(' ');
const regionNames = new Intl.DisplayNames(['en'], { type: 'region' });
const COUNTRIES = COUNTRY_CODES.map((c) => regionNames.of(c)).sort((a, b) => a.localeCompare(b));
const countrySelect = $('#country-select');
countrySelect.innerHTML = COUNTRIES.map((c) => `<option>${esc(c)}</option>`).join('');

function setCountry(value) {
  const name = value || DEFAULT_COUNTRY;
  // Keep values from older letters that aren't in the list.
  if (![...countrySelect.options].some((o) => o.value === name)) countrySelect.add(new Option(name, name), 0);
  countrySelect.value = name;
}
const form = $('#letter-form');
const ME_KEY = 'briefkarte.me';

const getMe = () => JSON.parse(localStorage.getItem(ME_KEY) || '{}');

function rememberMe(data) {
  const me = getMe();
  if (data.direction === 'sent') {
    Object.assign(me, { name: data.senderName || me.name, city: data.senderCity || me.city, country: data.senderCountry || me.country });
  } else {
    Object.assign(me, { name: data.recipientName || me.name, address: data.recipientAddress || me.address });
  }
  localStorage.setItem(ME_KEY, JSON.stringify(me));
}

// When adding a letter, fill in "my" side of the letter from last time,
// so only the friend's details need typing.
function prefillMe(direction) {
  const me = getMe();
  const f = form.elements;
  const mine = { senderName: me.name, senderCity: me.city, recipientName: me.name, recipientAddress: me.address };
  const mySide = direction === 'sent' ? ['senderName', 'senderCity'] : ['recipientName', 'recipientAddress'];
  for (const [field, value] of Object.entries(mine)) {
    if (mySide.includes(field)) {
      if (!f[field].value && value) f[field].value = value;
    } else if (value && f[field].value === value) {
      f[field].value = '';
    }
  }
  setCountry(direction === 'sent' ? me.country : DEFAULT_COUNTRY);
  f.arrived.checked = direction === 'received';
  renderAddressSuggestions();
}

// ------------------------------------------------------------------ autocomplete

// Everything we know about the people in your letters, most recent first.
function buildDirectory() {
  const names = new Map(); // key → display name
  const addresses = new Map(); // key → [{ address, label }, …]
  const places = new Map(); // key → [{ city, country }, …]
  const cities = new Set();
  const push = (map, key, value, same) => {
    const list = map.get(key) ?? [];
    if (!list.some((v) => same(v, value))) list.push(value);
    map.set(key, list);
  };
  for (const l of state.letters) {
    for (const name of [l.senderName, l.recipientName]) {
      if (name && !names.has(keyOf(name))) names.set(keyOf(name), name);
    }
    if (l.recipientName && l.recipientAddress) {
      push(addresses, keyOf(l.recipientName), { address: l.recipientAddress.trim(), label: l.recipientAddressLabel || '' }, (a, b) => sameAddress(a.address, b.address));
    }
    if (l.senderName && l.senderCity) {
      push(places, keyOf(l.senderName), { city: l.senderCity, country: l.senderCountry }, (a, b) => keyOf(a.city) === keyOf(b.city));
    }
    if (l.senderCity) cities.add(l.senderCity);
  }
  return { names, addresses, places, cities };
}

let directory = buildDirectory();

function fillDatalists() {
  directory = buildDirectory();
  $('#name-list').innerHTML = [...directory.names.values()].sort().map((n) => `<option value="${esc(n)}">`).join('');
  $('#city-list').innerHTML = [...directory.cities].sort().map((c) => `<option value="${esc(c)}">`).join('');
}

// Fill a field from the directory, unless the user typed something themselves.
// `dataset.auto` remembers what we filled in, so we can swap it out again
// when the name changes.
function autofill(field, value) {
  const untouched = !field.value.trim() || field.value === field.dataset.auto;
  if (!untouched) return false;
  field.value = value ?? '';
  field.dataset.auto = value ?? '';
  return true;
}

function onRecipientName() {
  const f = form.elements;
  const known = directory.addresses.get(keyOf(f.recipientName.value)) ?? [];
  autofill(f.recipientAddress, known[0]?.address);
  renderAddressSuggestions();
}

function onSenderName() {
  const f = form.elements;
  const place = directory.places.get(keyOf(f.senderName.value))?.[0];
  if (autofill(f.senderCity, place?.city) && place?.country) setCountry(place.country);
}

// When a friend has more than one known address, offer them all, by label
// where they have one. Also fills in the label of a known address.
function renderAddressSuggestions() {
  const f = form.elements;
  const box = $('#address-suggestions');
  const known = directory.addresses.get(keyOf(f.recipientName.value)) ?? [];
  const current = known.find((a) => sameAddress(a.address, f.recipientAddress.value));
  autofill(f.recipientAddressLabel, current?.label);
  const others = known.filter((a) => a !== current);
  box.hidden = !others.length;
  box.innerHTML = others.length
    ? `<span>Known addresses</span>${others
        .map((a) => `<button type="button" class="suggestion" data-index="${known.indexOf(a)}" title="${esc(a.address)}">${esc(a.label || a.address.split('\n').filter(Boolean).slice(0, 2).join(', '))}</button>`)
        .join('')}`
    : '';
}

$('#address-suggestions').addEventListener('click', (e) => {
  const btn = e.target.closest('.suggestion');
  if (!btn) return;
  const f = form.elements;
  const address = directory.addresses.get(keyOf(f.recipientName.value))?.[Number(btn.dataset.index)]?.address;
  if (address) {
    f.recipientAddress.value = address;
    f.recipientAddress.dataset.auto = address;
    renderAddressSuggestions();
  }
});

form.elements.recipientName.addEventListener('input', onRecipientName);
form.elements.senderName.addEventListener('input', onSenderName);
form.elements.recipientAddress.addEventListener('input', renderAddressSuggestions);

function openForm(letter = null) {
  state.editingId = letter?.id ?? null;
  form.reset();
  $('#form-error').hidden = true;
  $('#form-title').textContent = letter ? 'Edit letter' : 'A new letter';
  $('#save-letter').textContent = letter ? 'Save changes' : 'Save letter';
  const f = form.elements;
  fillDatalists();
  f.recipientAddress.dataset.auto = '';
  f.recipientAddressLabel.dataset.auto = '';
  f.senderCity.dataset.auto = '';
  if (letter) {
    for (const key of ['name', 'description', 'senderName', 'senderCity', 'recipientName', 'recipientAddress', 'recipientAddressLabel', 'dateSent', 'trackingNumber']) {
      f[key].value = letter[key] ?? '';
    }
    setCountry(letter.senderCountry);
    f.direction.value = letter.direction;
    f.arrived.checked = letter.status === 'delivered';
  } else {
    f.dateSent.value = new Date().toISOString().slice(0, 10);
    prefillMe('sent');
  }
  renderAddressSuggestions();
  dialog.showModal();
  f.name.focus();
}

$('#add-letter').addEventListener('click', () => openForm());
$('#cancel-letter').addEventListener('click', () => dialog.close());
$('#close-letter').addEventListener('click', () => dialog.close());

form.addEventListener('change', (e) => {
  if (e.target.name === 'direction' && !state.editingId) prefillMe(e.target.value);
});

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const fd = new FormData(form);
  const data = Object.fromEntries(fd.entries());
  data.status = fd.get('arrived') ? 'delivered' : 'in_transit';
  delete data.arrived;

  const saveBtn = $('#save-letter');
  saveBtn.disabled = true;
  saveBtn.textContent = 'Finding it on the map…';
  try {
    const letter = state.editingId
      ? await api('PUT', `/api/letters/${state.editingId}`, data)
      : await api('POST', '/api/letters', data);
    rememberMe(data);
    upsert(letter);
    shareLabel(letter);
    dialog.close();
    render();
    showView('map');
    select(letter.id);
    toast(state.editingId ? 'Letter updated' : 'Letter added');
  } catch (err) {
    $('#form-error').textContent = err.message;
    $('#form-error').hidden = false;
  } finally {
    saveBtn.disabled = false;
    saveBtn.textContent = state.editingId ? 'Save changes' : 'Save letter';
  }
});

// ------------------------------------------------------------------ go!

loadLetters().catch((err) => toast(err.message, true));
api('GET', '/api/version')
  .then(({ version }) => ($('#app-version').textContent = `Briefkarte ${version}`))
  .catch(() => {});
// Keep "checked 5 min ago" current.
setInterval(renderRefresh, 60 * 1000);
// Allow linking straight to the "new letter" form: /#new
if (location.hash === '#new') openForm();
