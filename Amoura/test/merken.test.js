// „Wie letztes Mal“ / „Für nächstes Mal merken“ (merken.js) und wo es in index.html hängt.
// Läuft ohne Browser und Netz: npm test
const test   = require('node:test');
const assert = require('node:assert/strict');
const fs     = require('node:fs');
const path   = require('node:path');
const M = require('../merken');
const { korbAusBestellung } = require('../nachbestellen');

const wurzel = path.join(__dirname, '..');
const index  = fs.readFileSync(path.join(wurzel, 'index.html'), 'utf8');
const TAG = 24 * 60 * 60 * 1000;
const JETZT = Date.parse('2026-12-06T19:00:00Z');

// So heißen die Positionen im Warenkorb von Amoura: Nummer, Name mit angeklebter Allergen-Kennung
const KORB = [
  { id: 1, name: '1 Pizza MargheritaA,G', preis: 14, basePreis: 7, qty: 2, extraDetails: [{ name: '28 cm', price: 2 }], note: 'gut durch' },
  { id: 2, name: 'Coca Cola', preis: 4, basePreis: 4, qty: 1, extraDetails: [], note: '' },
  { id: 3, name: 'Coca Cola 0,33 L', preis: 2.5, upsell: true },
  { id: 4, name: 'Coca Cola 1 Liter (GRATIS)', preis: 0, basePreis: 0, isFree: true, aktion: 'getraenk' },
];
const FORMULAR = { vorname: ' Lea ', nachname: 'Muster', telefon: '0171 1234567', email: 'lea@example.org',
                   strasse: 'Oststraße', hausnummer: '1a', ort: 'roland', zahlung: 'bar', passwort: 'nie' };

// Karte im Format von karteLesen (index.html)
const KARTE = {
  idBasis: 1,
  artikel: {
    '1 Pizza MargheritaA,G': [{ art: 'pizza', preis: 5, ausverkauft: false, s28: 2 }],
    'Coca Cola': [{ art: 'fest', preis: 2.5, ausverkauft: false }, { art: 'fest', preis: 4, ausverkauft: false }],
  },
  upsell: { 'Coca Cola 0,33 L': { preis: 2.5, ausverkauft: false } },
  pizzaExtras: {}, salatExtras: {}, pastaExtras: {},
};

test('eintragBauen: ohne Gratisartikel, Einzelpreis nur als Merkmal, nur bekannte Formularfelder', () => {
  const e = M.eintragBauen({ warenkorb: KORB, art: 'lieferung', formular: FORMULAR, jetzt: JETZT });
  assert.equal(e.ts, JETZT);
  assert.equal(e.art, 'lieferung');
  assert.deepEqual(e.positionen, [
    { name: '1 Pizza MargheritaA,G', extras: ['28 cm'], qty: 2, note: 'gut durch', p: 7 },
    { name: 'Coca Cola', extras: [], qty: 1, note: '', p: 4 },
    { name: 'Coca Cola 0,33 L', extras: [], qty: 1, note: '', p: 2.5 },
  ]);
  assert.deepEqual(Object.keys(e.formular).sort(), [...M.FELDER].sort());
  assert.equal(e.formular.vorname, 'Lea');
  assert.doesNotMatch(JSON.stringify(e), /preis|price|basePreis|GRATIS|nie/);
});

test('Alter: bis 180 Tage gültig, danach weg', () => {
  const e = M.eintragBauen({ warenkorb: KORB, art: 'abholung', formular: FORMULAR, jetzt: JETZT - 179 * TAG });
  assert.equal(M.zuAlt(e, JETZT), false);
  assert.ok(M.bereinigen(e, JETZT));
  const alt = { ...e, ts: JETZT - 181 * TAG };
  assert.equal(M.zuAlt(alt, JETZT), true);
  assert.equal(M.bereinigen(alt, JETZT), null);
  assert.equal(M.zuAlt({}, JETZT), true);
});

test('bereinigen: kaputte oder fremde Einträge fallen weg, Längen begrenzt, Merkmal p nur als Zahl', () => {
  for (const roh of [null, 'text', [], {}, { ts: JETZT }, { ts: JETZT, positionen: [] },
    { ts: JETZT, positionen: [{ name: '' }, null, 5] }, { ts: 'gestern', positionen: [{ name: 'X' }] }]) {
    assert.equal(M.bereinigen(roh, JETZT), null, JSON.stringify(roh));
  }
  const e = M.bereinigen({ ts: JETZT, art: 'irgendwas', formular: { email: 'a'.repeat(500), extra: 1 },
    positionen: [{ name: 'A'.repeat(500), qty: 1000, extras: ['x', 7, ''], note: 'n'.repeat(400), preis: 99, p: 'viel' },
                 { name: 'B', p: -3 }, { name: 'C', p: 4.004 }] }, JETZT);
  assert.equal(e.art, '');
  assert.equal(e.positionen[0].name.length, 160);
  assert.equal(e.positionen[0].qty, 99);
  assert.deepEqual(e.positionen[0].extras, ['x']);
  assert.equal(e.positionen[0].note.length, 150);
  assert.ok(!('preis' in e.positionen[0]) && !('p' in e.positionen[0]));
  assert.ok(!('p' in e.positionen[1]));
  assert.equal(e.positionen[2].p, 4);
  assert.equal(e.formular.email.length, 160);
  assert.ok(!('extra' in e.formular));
});

test('Kurztext der Leiste: Menge, Name ohne Nummer und ohne Allergen-Kennung, Größe in Klammern', () => {
  const e = M.eintragBauen({ warenkorb: KORB, art: 'abholung', formular: {}, jetzt: JETZT });
  assert.equal(M.kurztext(e.positionen), '2× Pizza Margherita (28 cm), 1× Coca Cola, 1× Coca Cola 0,33 L');
  assert.equal(M.anzeigeName({ name: '2 Pizza MozzarellaA' }), 'Pizza Mozzarella');
  assert.equal(M.anzeigeName({ name: '9 Pizza Funghi1,5' }), 'Pizza Funghi');
  assert.equal(M.anzeigeName({ name: 'Coca Cola light' }), 'Coca Cola light');
  assert.equal(M.anzeigeName({ name: 'Familienpizza 40 cm', extras: ['Mais'] }), 'Familienpizza 40 cm');
  const viele = [1, 2, 3, 4, 5].map(i => ({ name: `${i}0 Pizza ${i}`, qty: 1, extras: [] }));
  assert.equal(M.kurztext(viele), '1× Pizza 1, 1× Pizza 2, 1× Pizza 3 … und 2 weitere');
  assert.equal(M.kurztext([]), '');
});

test('alsBestellPositionen → „Erneut bestellen“: heutige Preise, das Merkmal findet die richtige Getränkesorte', () => {
  const e = M.eintragBauen({ warenkorb: KORB, art: 'abholung', formular: {}, jetzt: JETZT });
  const items = M.alsBestellPositionen(e.positionen);
  assert.deepEqual(items[0], { name: '1 Pizza MargheritaA,G', qty: 2, note: 'gut durch', extraDetails: [{ name: '28 cm' }], price: 7 });
  const r = korbAusBestellung(items, KARTE);
  assert.deepEqual(r.fehlt, []);
  assert.deepEqual(r.korb.map(i => [i.name, i.basePreis, i.qty]),
    [['1 Pizza MargheritaA,G', 7, 2], ['Coca Cola', 4, 1], ['Coca Cola 0,33 L', 2.5, 1]]);
  // Preise kommen aus der Karte: Pizza heute teurer → heutiger Preis, nicht der gemerkte
  const teurer = JSON.parse(JSON.stringify(KARTE));
  teurer.artikel['1 Pizza MargheritaA,G'][0].preis = 6;
  assert.equal(korbAusBestellung(items, teurer).korb[0].basePreis, 8);
  // ohne Merkmal fiele die Cola weg (zwei Sorten zu verschiedenen Preisen)
  assert.deepEqual(korbAusBestellung([{ name: 'Coca Cola', qty: 1 }], KARTE).fehlt, ['Coca Cola']);
});

test('ausKontoBestellung: jüngste brauchbare Bestellung aus dem Kundenkonto, ohne Formulardaten', () => {
  const liste = [
    { status: 'cancelled', createdAt: '2026-12-05T18:00:00Z', mode: 'lieferung', items: [{ name: '4 Pizza Salami', qty: 1 }] },
    { status: 'delivered', createdAt: '2026-12-01T18:00:00Z', mode: 'abholung',
      items: [{ name: '1 Pizza MargheritaA,G', qty: 1, price: 5, extraDetails: [{ name: '22 cm', price: 0 }] }] },
    { status: 'confirmed', createdAt: '2026-11-20T18:00:00Z', mode: 'lieferung', items: [{ name: '201 Pizzabrötchen', qty: 2 }] },
  ];
  const e = M.ausKontoBestellung(liste, JETZT);
  assert.equal(e.art, 'abholung');
  assert.deepEqual(e.positionen, [{ name: '1 Pizza MargheritaA,G', extras: ['22 cm'], qty: 1, note: '', p: 5 }]);
  assert.equal(Object.values(e.formular).join(''), '');
  assert.equal(M.ausKontoBestellung([], JETZT), null);
});

test('Anschlussstellen in index.html', () => {
  assert.match(index, /<script src="merken\.js"><\/script>/);
  assert.match(index, /schluessel: 'amouraGemerkt'/);
  assert.match(index, /backend: BACKEND_URL/);
  assert.match(index, /<div id="wie-letztes-mal" class="wie-letztes-mal"[^>]*hidden><\/div>/);
  // Leiste steht über der Karte, vor der ersten Kategorie
  const i = index.indexOf('id="wie-letztes-mal"');
  assert.ok(i > index.indexOf('id="searchNoResults"') && i < index.indexOf('id="familienpizza"'));
  // Häkchen standardmäßig aus
  const haken = /<input type="checkbox" id="c-merken"[^>]*>/.exec(index);
  assert.ok(haken && !/checked/.test(haken[0]));
  assert.match(index, /Für nächstes Mal merken: Adresse und Bestellung auf diesem Gerät speichern/);
  assert.match(index, /id="c-merken-loeschen"[^>]*>Gemerkte Daten löschen</);
  // gespeichert wird nur nach Erfolg (bar) bzw. nach bestätigter Zahlung (online, Kennung = Bestellnummer)
  assert.match(index, /Merken\.nachBestellung\(\);[^\n]*\n\s*closeCheckoutModal\(\);/);
  assert.match(index, /Merken\.vorDerZahlung\(data\.orderNum\)/);
  assert.match(index, /Merken\.zahlungsstand\(d, d\.orderNum\)/);
  assert.match(index, /Merken\.zahlungAbgebrochen\(\)/);
  // kein zweiter Weg in den Warenkorb: die Leiste geht über „Erneut bestellen“
  assert.match(index, /Nachbestellen\.inWarenkorb = function\(items, art\) \{ return inWarenkorb\(\{ items: items, art: art \}\); \};/);
  assert.match(index, /inWarenkorb: function\(items, art\) \{ return Nachbestellen\.inWarenkorb\(items, art\); \}/);
  const quelle = fs.readFileSync(path.join(wurzel, 'merken.js'), 'utf8');
  assert.doesNotMatch(quelle, /document\.cookie|warenkorb\.push|\(\?<=/);
});
