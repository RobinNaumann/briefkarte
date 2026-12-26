import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCenter, parseTracking } from '../lib/dhl.js';

test('parses Logistikzentrum city names', () => {
  assert.equal(parseCenter('Ihre Sendung wurde am 22.12.2026 in unserem Logistikzentrum Freiburg im Breisgau bearbeitet.').city, 'Freiburg im Breisgau');
  assert.equal(
    parseCenter('Ihre Sendung wurde am 23.12.2026 in unserem Logistikzentrum Braunschweig bearbeitet und geht am 23.12.2026 in die Zustellung.').city,
    'Braunschweig',
  );
  assert.equal(parseCenter('Die Sendung wurde im Brief-Zentrum Hamburg bearbeitet.').city, 'Hamburg');
  assert.equal(parseCenter('Die Sendung wurde im Start-Paketzentrum bearbeitet.'), null);
});

test('parses foreign places with country', () => {
  assert.deepEqual(parseCenter('Die Sendung wurde in Frankfurt (Deutschland) ins Ausland weitergeleitet.'), {
    kind: null, city: 'Frankfurt', country: 'Deutschland',
  });
});

test('parses a full DHL response', () => {
  const t = parseTracking({
    sendungen: [{
      sendungsdetails: {
        produktName: 'Brief',
        istZugestellt: false,
        sendungsverlauf: {
          status: 'Ihre Sendung wurde am 23.12.2026 in unserem Logistikzentrum Braunschweig bearbeitet und geht am 23.12.2026 in die Zustellung.',
          events: [
            { datum: '2026-12-23T03:36:49+01:00', status: 'Ihre Sendung wurde am 23.12.2026 in unserem Logistikzentrum Braunschweig bearbeitet und geht am 23.12.2026 in die Zustellung.' },
            { datum: '2026-12-22T19:17:07+01:00', status: 'Ihre Sendung wurde am 22.12.2026 in unserem Logistikzentrum Freiburg im Breisgau bearbeitet.' },
          ],
        },
      },
    }],
  });
  assert.deepEqual(t.stops.map((s) => s.city), ['Freiburg im Breisgau', 'Braunschweig']);
  assert.equal(t.delivered, false);
  assert.equal(t.outForDelivery, true);
});

test('handles unknown tracking numbers and rate limits', () => {
  assert.equal(parseTracking({ sendungen: [{ sendungNichtGefunden: { sendungsnummerUngueltig: true } }] }).found, false);
  assert.throws(() => parseTracking({ rateLimited: true }), /rate limit/);
});
