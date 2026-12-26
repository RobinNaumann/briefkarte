// Fetches and parses DHL tracking data ("Sendungsverfolgung").

const DHL_URL = 'https://www.dhl.de/int-verfolgen/data/search';

export async function fetchTracking(code) {
  const url = `${DHL_URL}?piececode=${encodeURIComponent(code)}&noRedirect=true&language=de`;
  const res = await fetch(url, {
    headers: {
      // DHL answers 404 to requests without a browser-like user agent.
      'User-Agent': 'Mozilla/5.0 (compatible; Briefkarte/1.0)',
      Accept: 'application/json',
      'Accept-Language': 'de-DE,de;q=0.9',
    },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`DHL responded with HTTP ${res.status}`);
  return parseTracking(await res.json());
}

// "…in unserem Logistikzentrum Freiburg im Breisgau bearbeitet."
// "…im Brief-Zentrum Hamburg eingetroffen."
const CENTER_RE =
  /\b((?:Start-|Ziel-)?(?:Logistik|Brief|Paket|Post|Fracht|Verteil)-?[Zz]entrum)\s+(?:in\s+)?([A-ZÄÖÜ].*?)(?=\s+(?:bearbeitet|eingetroffen|angekommen|sortiert|abgeholt|verladen|und|am)\b|[.,;:]|$)/;
// "Die Sendung wurde in Frankfurt (Deutschland) ins Ausland weitergeleitet."
const PLACE_COUNTRY_RE = /\bin\s+([A-ZÄÖÜ][^()]*?)\s+\(([^)]+)\)/;

export function parseCenter(status) {
  if (!status) return null;
  const m = status.match(CENTER_RE);
  if (m) return { kind: m[1], city: m[2].trim(), country: 'Deutschland' };
  const p = status.match(PLACE_COUNTRY_RE);
  if (p) return { kind: null, city: p[1].trim(), country: p[2].trim() };
  return null;
}

export function parseTracking(json) {
  if (json?.rateLimited) throw new Error('DHL rate limit reached, try again later');
  const s = json?.sendungen?.[0];
  if (!s) throw new Error('DHL returned no shipment');
  if (s.sendungNichtGefunden) {
    const nf = s.sendungNichtGefunden;
    return {
      found: false,
      message: nf.sendungsnummerUngueltig
        ? 'DHL does not know this tracking number (yet)'
        : 'No tracking data available yet',
      events: [],
      stops: [],
      delivered: false,
    };
  }

  const d = s.sendungsdetails ?? {};
  const v = d.sendungsverlauf ?? {};
  const events = (v.events ?? [])
    .map((e) => ({ date: e.datum, status: e.status, center: parseCenter(e.status) }))
    .sort((a, b) => new Date(a.date) - new Date(b.date));

  // Each distinct center along the way is a stop (consecutive duplicates collapse).
  const stops = [];
  for (const e of events) {
    if (e.center && stops.at(-1)?.city !== e.center.city) {
      stops.push({ ...e.center, date: e.date });
    }
  }

  const statusText = v.status ?? events.at(-1)?.status ?? '';
  return {
    found: true,
    product: d.produktName ?? null,
    statusText,
    statusDate: v.datumAktuellerStatus ?? events.at(-1)?.date ?? null,
    progress: v.fortschritt ?? null,
    maxProgress: v.maximalFortschritt ?? null,
    delivered: Boolean(d.istZugestellt) || /\bwurde\b.*\bzugestellt\b/i.test(statusText),
    outForDelivery: /in die Zustellung/i.test(statusText),
    events,
    stops,
  };
}
