// „Beliebt“ (beliebt.js, beliebt-server.js): Karte aus index.html lesen, Namen zurückführen,
// zählen, auswählen, Anschlussstellen. Läuft ohne Datenbank: npm test
const test   = require('node:test');
const assert = require('node:assert/strict');
const fs     = require('node:fs');
const path   = require('node:path');
const B = require('../beliebt');
const S = require('../beliebt-server');

const wurzel = path.join(__dirname, '..');
const index  = fs.readFileSync(path.join(wurzel, 'index.html'), 'utf8');
const server = fs.readFileSync(path.join(wurzel, 'server.js'), 'utf8');
const MENU = S.karteAusHtml(index);
const KARTE = B.kartenIndex(MENU);
const zu = n => { const a = B.zurueckfuehren(n, KARTE); return a ? a.name : null; };

test('Karte aus index.html: alle Einträge, Kategorien in der Reihenfolge der Seite', () => {
  assert.deepEqual(MENU.kategorien.map(k => k.id), ['familienpizza', 'pizza', 'spaghetti', 'rigatoni', 'tortellini', 'backofen',
    'gnocchi', 'haehnchen', 'auflaeufe', 'salate', 'rucola', 'pizzabroetchen', 'getraenke']);
  const anzahl = MENU.kategorien.reduce((s, k) => s + k.items.length, 0);
  assert.equal(anzahl, (index.match(/<div class="product-item"/g) || []).length);
  assert.deepEqual(MENU.kategorien[1].items[0], { num: '1', name: 'Pizza Margherita' });
  assert.deepEqual(MENU.kategorien[0].items[0], { num: '', name: 'Familienpizza 40 cm' });
});

test('Namen wie der Warenkorb sie bildet → Kartenartikel', () => {
  assert.equal(zu('1 Pizza MargheritaA,G'), '1 Pizza Margherita');      // Nummer + Titel mit angeklebter Allergen-Kennung
  assert.equal(zu('1 Pizza Margherita'), '1 Pizza Margherita');
  assert.equal(zu('Familienpizza 40 cm'), 'Familienpizza 40 cm');       // openPizzaPopup: ohne Nummer
  assert.equal(zu('202 Pizzabrötchen mit Käse'), '202 Pizzabrötchen'); // „Dazu noch etwas?“: eigener Name, gleiche Nummer
  assert.equal(zu('Pizzabrötchen mit Käse (GRATIS)'), null);            // Aktion
  assert.equal(zu('Coca Cola 1 Liter (GRATIS)'), null);                 // Dezember-Aktion
  assert.equal(zu('Pizza Margherita (groß) 🎁'), null);                 // frühere Stempelkarten-Prämie
  assert.equal(zu('Unbekanntes Gericht'), null);
  assert.equal(zu(''), null);
});

test('Getränke zählen nicht', () => {
  assert.equal(B.zurueckfuehren('Coca Cola', KARTE).zaehlt, false);
  assert.equal(B.zurueckfuehren('Fanta', KARTE).zaehlt, false);
  assert.equal(zu('Coca Cola 0,33 L'), null);                           // Zusatzartikel aus „Dazu noch etwas?“
  assert.equal(B.zurueckfuehren('1 Pizza MargheritaA,G', KARTE).zaehlt, true);
});

function bestellung(...items) { return { items: items.map(([name, qty]) => ({ name, qty })) }; }

test('Zählen: nach Menge sortiert, nur Namen, ohne Getränke und Gratis-Artikel', () => {
  const liste = [];
  for (let i = 0; i < 10; i++) liste.push(bestellung(['1 Pizza MargheritaA,G', 2], ['Coca Cola', 3], ['Coca Cola 1 Liter (GRATIS)', 1]));
  liste.push(bestellung(['202 Pizzabrötchen mit Käse', 4], ['Familienpizza 50 cm', 1], ['Pizzabrötchen mit Käse (GRATIS)', 9]));
  const r = B.zaehlen(liste, KARTE);
  assert.equal(r.positionen, 20 + 4 + 1);
  assert.deepEqual(r.artikel, []);                                      // unter 30
  liste.push(bestellung(['5 Pizza Salami1,2,3', 5]));
  const r2 = B.zaehlen(liste, KARTE);
  assert.equal(r2.positionen, 30);
  assert.equal(r2.artikel[0], '1 Pizza Margherita');
  assert.ok(r2.artikel.includes('202 Pizzabrötchen') && r2.artikel.includes('Familienpizza 50 cm'));
  assert.ok(r2.artikel.every(n => typeof n === 'string' && !/Cola|GRATIS/.test(n)));
});

test('Auswahl der Seite: nur was es gibt, nicht ausverkauft, höchstens 6', () => {
  const karte = ['1 Pizza Margherita', '5 Pizza Salami', '202 Pizzabrötchen', 'Familienpizza 40 cm', '6 Pizza Prosciutto', '7 Pizza Funghi', '8 Pizza Tonno', '9 Pizza Hawaii']
    .map(n => ({ schluessel: B.schluessel(n), ausverkauft: n === '5 Pizza Salami' }));
  const namen = ['5 Pizza Salami', '1 Pizza Margherita', 'Gibt es nicht', '202 Pizzabrötchen', 'Familienpizza 40 cm', '6 Pizza Prosciutto', '7 Pizza Funghi', '8 Pizza Tonno', '9 Pizza Hawaii'];
  assert.deepEqual(B.auswahl(namen, karte), [0, 2, 3, 4, 5, 6]);
  assert.deepEqual(B.auswahl([], karte), []);
});

test('Server: zählt nur echte Bestellungen der letzten 60 Tage, Karte aus index.html, ohne Zahlen', async () => {
  let abfrage = null;
  const Order = { find(q) { abfrage = q; return { select() { return { lean: async () => [bestellung(['1 Pizza MargheritaA,G', 30])] }; } }; } };
  const jetzt = new Date('2026-12-06T12:00:00Z');
  const artikel = await S.berechnen({ Order, karteHtmlDatei: path.join(wurzel, 'index.html'), jetzt });
  assert.deepEqual(artikel, ['1 Pizza Margherita']);
  assert.deepEqual(abfrage.status, { $nin: ['cancelled', 'awaiting_payment'] });
  assert.equal(abfrage.createdAt.$gte.toISOString(), '2026-10-07T12:00:00.000Z');
  assert.ok(!('source' in abfrage));
});

test('Anschlussstellen', () => {
  assert.match(server, /require\('\.\/beliebt-server'\)\(app, \{ Order, karteHtmlDatei: path\.join\(__dirname, 'index\.html'\) \}\)/);
  assert.match(index, /<section id="beliebt" class="beliebt"[^>]*hidden><\/section>/);
  const i = index.indexOf('id="beliebt"');
  assert.ok(i > index.indexOf('id="wie-letztes-mal"') && i < index.indexOf('id="familienpizza"'));
  assert.match(index, /<script src="beliebt\.js"><\/script>/);
  assert.match(index, /Beliebt\.starten\(\{ backend: BACKEND_URL, abschnitt: 'beliebt' \}\)/);
  const quelle = fs.readFileSync(path.join(wurzel, 'beliebt.js'), 'utf8');
  assert.match(quelle, /el\.click\(\)/);
  assert.match(quelle, /querySelectorAll\('sup'\)/);                    // Titel ohne Allergen-Hochzahl
  assert.doesNotMatch(quelle, /warenkorb|localStorage/);
});
