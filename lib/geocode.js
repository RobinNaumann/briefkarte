// Geocoding via OpenStreetMap Nominatim, with a persistent cache and the
// 1 request/second rate limit required by Nominatim's usage policy.

import { readFile, writeFile, rename } from 'node:fs/promises';
import path from 'node:path';

const NOMINATIM = 'https://nominatim.openstreetmap.org/search';
const USER_AGENT = 'Briefkarte/1.0 (self-hosted personal letter map)';

let cacheFile;
let cache = {};
let queue = Promise.resolve();
let lastRequest = 0;

export async function initGeocoder(dataDir) {
  cacheFile = path.join(dataDir, 'geocache.json');
  try {
    cache = JSON.parse(await readFile(cacheFile, 'utf8'));
  } catch {
    cache = {};
  }
}

async function saveCache() {
  const tmp = `${cacheFile}.tmp`;
  await writeFile(tmp, JSON.stringify(cache, null, 2));
  await rename(tmp, cacheFile);
}

const normalize = (q) => q.replace(/\s+/g, ' ').trim().toLowerCase();

function lookup(query) {
  // Serialize requests so we never exceed one per second.
  const run = queue.then(async () => {
    const wait = lastRequest + 1100 - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastRequest = Date.now();
    const url = `${NOMINATIM}?format=json&limit=1&q=${encodeURIComponent(query)}`;
    const res = await fetch(url, {
      headers: { 'User-Agent': USER_AGENT, 'Accept-Language': 'en,de' },
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) throw new Error(`Geocoder responded with HTTP ${res.status}`);
    const [hit] = await res.json();
    return hit ? { lat: Number(hit.lat), lon: Number(hit.lon), label: hit.display_name } : null;
  });
  queue = run.catch(() => {});
  return run;
}

export async function geocode(query) {
  if (!query || !query.trim()) return null;
  const key = normalize(query);
  if (key in cache) return cache[key];
  const result = await lookup(query);
  cache[key] = result; // cache misses too, so we don't hammer the API
  await saveCache();
  return result;
}

// A postal address may contain lines Nominatim can't resolve (c/o, apartment
// numbers…). Try the full address first, then progressively shorter tails.
export async function geocodeAddress(address) {
  const lines = (address ?? '')
    .split(/\n|,/)
    .map((l) => l.trim())
    .filter(Boolean);
  for (let start = 0; start < lines.length; start++) {
    const hit = await geocode(lines.slice(start).join(', '));
    if (hit) return hit;
  }
  return null;
}
