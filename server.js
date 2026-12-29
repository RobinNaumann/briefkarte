import http from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { Store } from './lib/store.js';
import { initGeocoder, geocode, geocodeAddress } from './lib/geocode.js';
import { fetchTracking } from './lib/dhl.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(ROOT, 'public');
const DATA_DIR = process.env.DATA_DIR ?? path.join(ROOT, 'data');
const PORT = Number(process.env.PORT ?? 3000);
// Set by the Dockerfile; "dev" when running from a checkout.
const VERSION = process.env.APP_VERSION || 'dev';
// Pause between DHL requests when refreshing several letters, to go easy on the API.
const DHL_PAUSE_MS = 1000;

await mkdir(DATA_DIR, { recursive: true });
await initGeocoder(DATA_DIR);
const store = new Store(DATA_DIR);
await store.load();

// ---------------------------------------------------------------- letters

const FIELDS = [
  'direction', 'name', 'description', 'senderName', 'senderCity', 'senderCountry',
  'recipientName', 'recipientAddress', 'recipientAddressLabel', 'dateSent', 'trackingNumber', 'status',
];
const LABEL_MAX = 60;

function sanitize(input) {
  const out = {};
  for (const f of FIELDS) {
    if (input[f] !== undefined) out[f] = String(input[f] ?? '').trim().slice(0, 2000);
  }
  if (out.direction && !['sent', 'received'].includes(out.direction)) out.direction = 'sent';
  if (out.status && !['in_transit', 'delivered'].includes(out.status)) out.status = 'in_transit';
  if (out.recipientAddressLabel) out.recipientAddressLabel = out.recipientAddressLabel.replace(/\s+/g, ' ').slice(0, LABEL_MAX);
  if (out.trackingNumber) out.trackingNumber = out.trackingNumber.replace(/\s+/g, '').toUpperCase();
  return out;
}

// A label ("Home", "Work in Brazil") belongs to a friend's address, not to one
// letter: saving it on one letter gives every letter to that address the same label.
const sameText = (a, b) => (a ?? '').trim().replace(/\s+/g, ' ').toLowerCase() === (b ?? '').trim().replace(/\s+/g, ' ').toLowerCase();

function shareLabel(letter) {
  if (!letter.recipientName || !letter.recipientAddress) return [];
  const changed = [];
  for (const other of store.all()) {
    if (other === letter || other.recipientAddressLabel === letter.recipientAddressLabel) continue;
    if (sameText(other.recipientName, letter.recipientName) && sameText(other.recipientAddress, letter.recipientAddress)) {
      other.recipientAddressLabel = letter.recipientAddressLabel;
      changed.push(other.id);
    }
  }
  return changed;
}

async function locate(letter) {
  const from = [letter.senderCity, letter.senderCountry].filter(Boolean).join(', ');
  const [fromGeo, toGeo] = [await geocode(from).catch(() => null), await geocodeAddress(letter.recipientAddress).catch(() => null)];
  letter.geo = { from: fromGeo, to: toGeo };
}

async function track(letter) {
  if (!letter.trackingNumber) {
    letter.tracking = null;
    return;
  }
  try {
    const t = await fetchTracking(letter.trackingNumber);
    for (const stop of t.stops) {
      stop.geo = await geocode(`${stop.city}, ${stop.country}`).catch(() => null);
    }
    letter.tracking = { ...t, checkedAt: new Date().toISOString(), error: null };
    // Tracking may only ever move a letter forward to "delivered";
    // switching back to "in transit" is left to the user.
    if (t.delivered) letter.status = 'delivered';
  } catch (err) {
    letter.tracking = { ...(letter.tracking ?? { events: [], stops: [] }), checkedAt: new Date().toISOString(), error: err.message };
  }
}

async function createLetter(input) {
  const data = sanitize(input);
  if (!data.name) throw new HttpError(400, 'A letter needs a name');
  const now = new Date().toISOString();
  const letter = {
    id: randomUUID(),
    direction: 'sent',
    description: '',
    senderName: '',
    senderCity: '',
    senderCountry: '',
    recipientName: '',
    recipientAddress: '',
    recipientAddressLabel: '',
    dateSent: now.slice(0, 10),
    trackingNumber: '',
    status: 'in_transit',
    ...data,
    createdAt: now,
    updatedAt: now,
  };
  await locate(letter);
  await track(letter);
  if ('recipientAddressLabel' in data) shareLabel(letter);
  return store.add(letter);
}

async function updateLetter(id, input) {
  const letter = store.get(id);
  if (!letter) throw new HttpError(404, 'Letter not found');
  const data = sanitize(input);
  if ('name' in data && !data.name) throw new HttpError(400, 'A letter needs a name');
  const trackingChanged = 'trackingNumber' in data && data.trackingNumber !== letter.trackingNumber;
  Object.assign(letter, data, { updatedAt: new Date().toISOString() });
  await locate(letter);
  if (trackingChanged) await track(letter);
  if ('recipientAddressLabel' in data) shareLabel(letter);
  await store.save();
  return letter;
}

async function refreshLetter(id) {
  const letter = store.get(id);
  if (!letter) throw new HttpError(404, 'Letter not found');
  await locate(letter);
  await track(letter);
  await store.save();
  return letter;
}

// Tracking is only checked when the user asks for it: one letter at a time,
// or all letters still on their way via refreshAll(). Nothing runs on a timer.
let refreshing = null;
// How far the running refreshAll() has got, so the page can show progress.
let progress = { running: false, done: 0, total: 0, failed: 0, current: null };

function refreshAll() {
  // A second click while a refresh is running joins the running one.
  refreshing ??= (async () => {
    const due = store.all().filter((l) => l.status === 'in_transit' && l.trackingNumber);
    progress = { running: true, done: 0, total: due.length, failed: 0, current: null };
    for (const [i, letter] of due.entries()) {
      progress.current = letter.name;
      if (i > 0) await new Promise((r) => setTimeout(r, DHL_PAUSE_MS));
      await track(letter);
      if (letter.tracking?.error) progress.failed++;
      progress.done++;
    }
    progress.current = null;
    await store.save();
    return { checked: due.length, failed: progress.failed, letters: store.all() };
  })().finally(() => {
    progress.running = false;
    refreshing = null;
  });
  return refreshing;
}

// ---------------------------------------------------------------- http

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function readJson(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 100_000) throw new HttpError(413, 'Request too large');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  } catch {
    throw new HttpError(400, 'Invalid JSON');
  }
}

function send(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

async function serveStatic(pathname, res) {
  const file = path.normalize(path.join(PUBLIC_DIR, pathname === '/' ? 'index.html' : pathname));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) throw new HttpError(403, 'Forbidden');
  try {
    const body = await readFile(file);
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] ?? 'application/octet-stream' });
    res.end(body);
  } catch {
    throw new HttpError(404, 'Not found');
  }
}

async function route(req, res) {
  const { pathname } = new URL(req.url, 'http://localhost');
  const m = pathname.match(/^\/api\/letters(?:\/([\w-]+))?(\/refresh)?$/);

  if (m) {
    const [, id, refresh] = m;
    if (!id && req.method === 'GET') return send(res, 200, store.all());
    if (!id && req.method === 'POST') return send(res, 201, await createLetter(await readJson(req)));
    if (id && refresh && req.method === 'POST') return send(res, 200, await refreshLetter(id));
    if (id && !refresh && req.method === 'GET') {
      const letter = store.get(id);
      if (!letter) throw new HttpError(404, 'Letter not found');
      return send(res, 200, letter);
    }
    if (id && !refresh && req.method === 'PUT') return send(res, 200, await updateLetter(id, await readJson(req)));
    if (id && !refresh && req.method === 'DELETE') {
      if (!(await store.remove(id))) throw new HttpError(404, 'Letter not found');
      res.writeHead(204).end();
      return;
    }
    throw new HttpError(405, 'Method not allowed');
  }

  if (pathname === '/api/version') {
    if (req.method !== 'GET') throw new HttpError(405, 'Method not allowed');
    return send(res, 200, { version: VERSION });
  }

  if (pathname === '/api/refresh') {
    if (req.method === 'GET') return send(res, 200, progress);
    if (req.method !== 'POST') throw new HttpError(405, 'Method not allowed');
    return send(res, 200, await refreshAll());
  }

  if (pathname.startsWith('/api/')) throw new HttpError(404, 'Not found');
  if (req.method !== 'GET') throw new HttpError(405, 'Method not allowed');
  return serveStatic(pathname, res);
}

const server = http.createServer(async (req, res) => {
  try {
    await route(req, res);
  } catch (err) {
    const status = err.status ?? 500;
    if (status === 500) console.error(err);
    if (!res.headersSent) send(res, status, { error: status === 500 ? 'Something went wrong' : err.message });
  }
});

server.listen(PORT, () => {
  console.log(`✉️  Briefkarte is running at http://localhost:${PORT}`);
});
