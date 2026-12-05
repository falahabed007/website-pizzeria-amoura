// „Erneut bestellen“ (nachbestellen.js): alte Bestellung → Warenkorb zu heutigen Preisen.
// Läuft ohne Datenbank und ohne Browser: npm test
const test   = require('node:test');
const assert = require('node:assert/strict');
const fs     = require('node:fs');
const path   = require('node:path');
const { korbAusBestellung, zusammenfuehren } = require('../nachbestellen');

// Karte, wie karteLesen in index.html sie liefert (Ausschnitt mit heutigen Preisen)
function karte(aenderung) {
  const k = {
    idBasis: 1000,
    artikel: {
      '6 Pizza Salami1,2,3,4':       [{ art: 'pizza', preis: 6.5, s28: 2.5, ausverkauft: false }],
      '1 Pizza MargheritaA,G':       [{ art: 'pizza', preis: 5, s28: 2, ausverkauft: false }],
      '80 Bolognese':                [{ art: 'pasta', preis: 9, ausverkauft: false }],
      '150 Insalata Mista':          [{ art: 'salat', preis: 7, ausverkauft: false }],
      '201 Pizzabrötchen':           [{ art: 'dip', preis: 3.5, ausverkauft: false }],
      '203 Pizzabrötchen nach Wunsch': [{ art: 'pb', preis: 7.5, ausverkauft: false }],
      '135 Broccoli AuflaufA,B,D,F': [{ art: 'fest', preis: 10, ausverkauft: false }],
      'Familienpizza 40 cm':         [{ art: 'familie', preis: 22, ausverkauft: false }],
      'Coca Cola': [
        { art: 'fest', preis: 2.5, ausverkauft: false },   // 0,33 L
        { art: 'fest', preis: 4, ausverkauft: false },     // 1,0 L
      ],
      'Mineralwasser': [{ art: 'fest', preis: 2.5, ausverkauft: false }],
    },
    upsell: {
      'Coca Cola 0,33 L':           { preis: 2.5, ausverkauft: false },
      '201 Pizzabrötchen':          { preis: 3.5, ausverkauft: false },
      '202 Pizzabrötchen mit Käse': { preis: 6.5, ausverkauft: false },
    },
    pizzaExtras: { Salami: 1, Gyros: 1.5 },
    salatExtras: { Ei: 1, Lachs: 1.5 },
    pastaExtras: { 'Mit Käse überbacken': 1 },
    pbZutaten: ['Schinken', 'Salami', 'Käse'], pbMax: 2, dipPreis: 0.5,
    familie: { extras: ['Salami', 'Pilze', 'Mais', 'Ei'], preis: 3, frei: 3 },
  };
  return aenderung ? aenderung(k) || k : k;
}
const pos = (name, price, qty, extras, note) =>
  ({ name, price, qty, extraDetails: (extras || []).map(n => ({ name: n, price: 99 })), note: note || '' });

test('Pizza: Größe und Extras zu heutigen Preisen, alter Preis zählt nicht', () => {
  const r = korbAusBestellung([pos('6 Pizza Salami1,2,3,4', 1.11, 2, ['28 cm', 'Salami', 'Gyros'], 'ohne Zwiebeln')], karte());
  assert.deepEqual(r.fehlt, []);
  assert.deepEqual(r.korb, [{
    id: 1000, name: '6 Pizza Salami1,2,3,4', basePreis: 11.5, qty: 2, preis: 23,
    extraDetails: [{ name: '28 cm', price: 2.5 }, { name: 'Salami', price: 1 }, { name: 'Gyros', price: 1.5 }],
    note: 'ohne Zwiebeln',
  }]);
});

test('Pizza: 22 cm ohne Aufschlag; ohne Größe oder mit unbekanntem Extra fällt sie weg', () => {
  const r = korbAusBestellung([
    pos('1 Pizza MargheritaA,G', 5, 1, ['22 cm']),
    pos('1 Pizza MargheritaA,G', 5, 1, []),
    pos('1 Pizza MargheritaA,G', 5, 1, ['22 cm', 'Trüffel']),
  ], karte());
  assert.equal(r.korb.length, 1);
  assert.equal(r.korb[0].basePreis, 5);
  assert.deepEqual(r.fehlt, ['1 Pizza MargheritaA,G', '1 Pizza MargheritaA,G']);
});

test('Pasta und Salat: Extras aus der heutigen Liste, mit richtigem Extrapreis', () => {
  const r = korbAusBestellung([
    { name: '80 Bolognese', price: 10, qty: 1, extraDetails: [{ name: 'Mit Käse überbacken', price: 0 }] },
    pos('150 Insalata Mista', 8.5, 1, ['Ei', 'Lachs']),
  ], karte());
  assert.deepEqual(r.fehlt, []);
  assert.equal(r.korb[0].basePreis, 10);
  assert.deepEqual(r.korb[0].extraDetails, [{ name: 'Mit Käse überbacken', price: 1 }]);
  assert.equal(r.korb[1].basePreis, 9.5);
});

test('Pizzabrötchen: Dips zum heutigen Dip-Preis, Wunsch-Brötchen mit höchstens zwei Zutaten', () => {
  const r = korbAusBestellung([
    pos('201 Pizzabrötchen', 4.5, 1, ['2× Knoblauch-Dip']),
    pos('203 Pizzabrötchen nach Wunsch', 9, 1, ['Schinken', 'Käse', '1× Knoblauch-Dip', '2× Kräuter-Dip']),
    pos('203 Pizzabrötchen nach Wunsch', 7.5, 1, ['Schinken', 'Käse', 'Salami']),
    pos('203 Pizzabrötchen nach Wunsch', 7.5, 1, ['Thunfisch']),
  ], karte());
  assert.equal(r.korb.length, 2);
  assert.deepEqual(r.korb[0].extraDetails, [{ name: '2× Knoblauch-Dip', price: 1 }]);
  assert.equal(r.korb[0].basePreis, 4.5);
  assert.deepEqual(r.korb[1].extraDetails, [
    { name: 'Schinken', price: 0 }, { name: 'Käse', price: 0 },
    { name: '1× Knoblauch-Dip', price: 0.5 }, { name: '2× Kräuter-Dip', price: 1 },
  ]);
  assert.equal(r.korb[1].basePreis, 9);
  assert.deepEqual(r.fehlt, ['203 Pizzabrötchen nach Wunsch', '203 Pizzabrötchen nach Wunsch']);
});

test('Familienpizza: drei Zutaten inklusive, jede weitere zum heutigen Aufpreis', () => {
  const r = korbAusBestellung([pos('Familienpizza 40 cm', 25, 1, ['Salami', 'Pilze', 'Mais', 'Ei'])], karte());
  assert.deepEqual(r.korb[0].extraDetails.map(e => e.price), [0, 0, 0, 3]);
  assert.equal(r.korb[0].basePreis, 25);
});

test('Gleichnamige Getränke: der alte Preis findet die Sorte, der neue Preis gilt', () => {
  const heute = karte(k => { k.artikel['Coca Cola'][1].preis = 4.2; });
  // 2,50 € war die 0,33 L, die es heute noch zu 2,50 € gibt
  let r = korbAusBestellung([pos('Coca Cola', 2.5, 3)], heute);
  assert.equal(r.korb[0].basePreis, 2.5);
  assert.equal(r.korb[0].preis, 7.5);
  // 4,00 € passt heute zu keiner Sorte mehr: nicht raten, sondern melden
  r = korbAusBestellung([pos('Coca Cola', 4, 1)], heute);
  assert.deepEqual(r.korb, []);
  assert.deepEqual(r.fehlt, ['Coca Cola']);
  // ohne Preisänderung: 4,00 € ist eindeutig die 1,0 L
  r = korbAusBestellung([pos('Coca Cola', 4, 1)], karte());
  assert.equal(r.korb[0].basePreis, 4);
});

test('Ausverkauft oder nicht mehr auf der Karte: weglassen und melden', () => {
  const heute = karte(k => { k.artikel['80 Bolognese'][0].ausverkauft = true; k.upsell['Coca Cola 0,33 L'].ausverkauft = true; });
  const r = korbAusBestellung([
    pos('80 Bolognese', 9, 1), pos('999 Pizza Gibtsnicht', 9, 1), pos('Coca Cola 0,33 L', 2.5, 1),
    pos('Mineralwasser', 2.5, 1),
  ], heute);
  assert.deepEqual(r.korb.map(i => i.name), ['Mineralwasser']);
  assert.deepEqual(r.fehlt, ['80 Bolognese', '999 Pizza Gibtsnicht', 'Coca Cola 0,33 L']);
});

test('Artikel aus „Dazu noch etwas?“: Preis vom heutigen Knopf', () => {
  const heute = karte(k => { k.upsell['202 Pizzabrötchen mit Käse'].preis = 6.8; });
  const r = korbAusBestellung([pos('202 Pizzabrötchen mit Käse', 6.5, 1), pos('Coca Cola 0,33 L', 2.5, 2)], heute);
  assert.deepEqual(r.fehlt, []);
  assert.deepEqual(r.korb.map(i => [i.name, i.basePreis, i.preis]), [
    ['202 Pizzabrötchen mit Käse', 6.8, 6.8], ['Coca Cola 0,33 L', 2.5, 5],
  ]);
});

test('Gratisgaben werden nie kopiert (Aktion und frühere Stempelkarte), auch nicht gemeldet', () => {
  const r = korbAusBestellung([
    pos('Coca Cola 1 Liter (GRATIS)', 0, 1),
    pos('Pizzabrötchen mit Käse (GRATIS)', 0, 1),
    pos('Pizza Margherita (groß) 🎁', 0, 1, ['28 cm']),
    pos('1 Pizza MargheritaA,G', 0, 1, ['22 cm'], 'Gratis-Prämie (Stempelkarte)'),
    pos('Mineralwasser', 2.5, 1),
  ], karte());
  assert.deepEqual(r.korb.map(i => i.name), ['Mineralwasser']);
  assert.deepEqual(r.fehlt, []);
  assert.ok(r.korb.every(i => !i.isFree));
});

test('Artikel ohne Auswahl mit Extras lässt sich nicht nachbauen', () => {
  const r = korbAusBestellung([pos('135 Broccoli AuflaufA,B,D,F', 10, 1, ['Käse'])], karte());
  assert.deepEqual(r.fehlt, ['135 Broccoli AuflaufA,B,D,F']);
});

test('Menge 1 bis 99, Anmerkung höchstens 150 Zeichen, Unsinn wird übergangen', () => {
  const r = korbAusBestellung([
    null, 'x', { name: '' },
    { name: 'Mineralwasser', price: 2.5, qty: 500, note: 'x'.repeat(300) },
    { name: 'Mineralwasser', price: 2.5, qty: -3 },
  ], karte());
  assert.equal(r.korb[0].qty, 99);
  assert.equal(r.korb[0].note.length, 150);
  assert.equal(r.korb[1].qty, 1);
  assert.equal(korbAusBestellung('kaputt', karte()).korb.length, 0);
});

test('Zusammenführen: gleiche Zeile erhöht die Menge, Gratis-Artikel bleibt unberührt', () => {
  const alt = [
    { id: 1, name: 'Mineralwasser', preis: 2.5, basePreis: 2.5, qty: 1, extraDetails: [], note: '' },
    { id: 2, name: 'Coca Cola 1 Liter (GRATIS)', preis: 0, basePreis: 0, isFree: true },
    { id: 3, name: 'Coca Cola 0,33 L', preis: 2.5, upsell: true },   // aus „Dazu noch etwas?“, ohne qty/basePreis
  ];
  const neu = korbAusBestellung([pos('Mineralwasser', 2.5, 2), pos('Coca Cola 0,33 L', 2.5, 1)], karte()).korb;
  const k = zusammenfuehren(alt, neu);
  assert.equal(k.length, 3);
  assert.equal(k[0].qty, 3);
  assert.equal(k[0].preis, 7.5);
  assert.equal(k[2].qty, 2);
  assert.equal(k[2].preis, 5);
  assert.equal(k[1].preis, 0);
});

test('index.html: liest reorderItems, rechnet die Aktion neu und schickt das Kunden-Token auf allen Bestellwegen', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  assert.match(html, /<script src="nachbestellen\.js"><\/script>/);
  assert.match(html, /localStorage\.removeItem\(EINTRAEGE\)/);
  assert.match(html, /Nachbestellen\.zusammenfuehren\(warenkorb, r\.korb\);\s*addFreePizzaIfNeeded\(\);/);
  // bar (/api/orders), Stripe und PayPal laufen über bestellKopf()
  assert.equal((html.match(/headers: bestellKopf\(\)/g) || []).length, 2);
  assert.match(html, /redirectToOnlinePayment\('\/api\/create-paypal-order'/);
  assert.match(html, /redirectToOnlinePayment\('\/api\/create-stripe-checkout'/);
  // keine Stempelkarte zurück
  assert.doesNotMatch(html, /stempel/i);
});
