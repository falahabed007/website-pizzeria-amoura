// Umsatzsteuer im Monatsbericht: Rechenkern (umsatzsteuer.js), Kartentabelle (ust-karte.json)
// und die Seiten im Berichtsdokument (ust-pdf.js). Laeuft ohne Datenbank und ohne .env: npm test
//
// umsatzsteuer.js und ust-pdf.js sind an allen Standorten Byte fuer Byte gleich und kommen aus dem
// Werkzeug berichte-nachbauen/ust; hier nicht von Hand aendern. Nur ust-karte.json gehoert dem Laden
// (im Werkzeug karten/pizzeria-amoura.json, beide gleich halten).
//
// Amouras Karte steht in index.html (kein menu.json): jedes .product-item mit <h3>-Namen und Preis,
// dazu die Upsell-Artikel vor der Kasse und die Extras mit Preis (pizzaExtrasList, saladExtrasList,
// Groessen, Dips, Familienpizza ab der vierten Zutat).
const test        = require('node:test');
const assert      = require('node:assert/strict');
const path        = require('path');
const fs          = require('fs');
const PDFDocument = require('pdfkit');
const Ust         = require('../umsatzsteuer');
const UstPdf      = require('../ust-pdf');

const TABELLE = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'ust-karte.json'), 'utf8'));
const KARTE   = Ust.karteBauen(TABELLE);
const HTML    = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const TAG     = '2026-11-20T17:00:00Z';

const bestellung = (items, extra = {}) => {
  const warenwert = items.reduce((s, i) => s + i.price * (i.qty || 1), 0);
  const o = { orderNum: 1, mode: 'lieferung', payment: 'bar', createdAt: TAG, deliveryFee: 0, serviceFee: 0.99, discount: 0, items, ...extra };
  if (o.total === undefined) o.total = Math.round((warenwert + o.deliveryFee + o.serviceFee - o.discount) * 100) / 100;
  return o;
};
const pos = (name, price, qty = 1, extraDetails = []) => ({ name, price, qty, extraDetails });
const euro = t => Number(String(t).replace(/[^\d,]/g, '').replace(',', '.'));

// ─── Karte aus index.html lesen ───────────────────────────────────
// Name wie im Warenkorb: der <h3>-Text (Artikelnummer steht dort schon vorn)
function kartenArtikel() {
  const re = /<div class="product-item"[^>]*>[\s\S]*?<h3>([^<]+)<\/h3>(?:\s*<p>([^<]*)<\/p>)?[\s\S]*?<div class="price">([^<]+)<\/div>/g;
  const liste = [];
  let m;
  const von = HTML.indexOf('id="getraenke"'), bis = HTML.indexOf('<style>', von);   // Abschnitt Getraenke
  while ((m = re.exec(HTML))) {
    liste.push({ name: m[1].trim(), info: (m[2] || '').trim(), preis: euro(m[3]), getraenk: m.index > von && m.index < bis });
  }
  return liste;
}
function upsellArtikel() {
  return [...HTML.matchAll(/addUpsellItem\('([^']+)',\s*([\d.]+)/g)].map(m => ({ name: m[1], preis: Number(m[2]) }));
}
function extrasMitPreis() {
  const namen = new Set();
  for (const liste of ['pizzaExtrasList', 'saladExtrasList', 'famExtrasList']) {
    const block = HTML.match(new RegExp(`const ${liste} = \\[([\\s\\S]*?)\\];`));
    assert.ok(block, `${liste} nicht in index.html gefunden`);
    for (const m of block[1].matchAll(/n:\s*"([^"]+)"/g)) namen.add(m[1]);
  }
  for (const g of ['22 cm', '28 cm']) namen.add(g);
  for (let n = 1; n <= 9; n++) { namen.add(`${n}× Knoblauch-Dip`); namen.add(`${n}× Kräuter-Dip`); }
  return [...namen];
}

// ─── Rechenkern: Stichproben ──────────────────────────────────────

test('nur Speisen: alles 7 %', () => {
  const u = Ust.aufteilen(bestellung([pos('6 Pizza Salami', 8), pos('80 Bolognese', 10)], { deliveryFee: 2 }), KARTE);
  assert.equal(u.brutto7, 20.99);
  assert.equal(u.brutto19, 0);
  assert.equal(u.netto7, 19.62);
  assert.equal(u.ust7, 1.37);
  assert.deepEqual(u.unklar, []);
});

test('nur Getraenke: alles 19 %, auch Servicegebuehr', () => {
  const u = Ust.aufteilen(bestellung([pos('Coca Cola', 2.5, 2)], { mode: 'abholung' }), KARTE);
  assert.equal(u.brutto7, 0);
  assert.equal(u.brutto19, 5.99);
  assert.equal(u.netto19, 5.03);
  assert.equal(u.ust19, 0.96);
  assert.equal(u.gruppen.service19, 0.99);
});

test('gemischt: Liefer- und Servicegebuehr anteilig nach Warenwert, Extras folgen der Pizza', () => {
  // Warenwert 10,00 € Pizza (Positionspreis samt Extras) + 2,50 € Getraenk = 12,50 €; Getraenkeanteil 20 %
  const o = bestellung([pos('6 Pizza Salami', 10, 1, [{ name: '28 cm', price: 2 }, { name: 'Gorgonzola', price: 1 }]), pos('Fanta', 2.5)],
    { deliveryFee: 2.5, serviceFee: 0.99, total: 15.99 });
  const u = Ust.aufteilen(o, KARTE);
  assert.equal(u.anteil19, 0.2);
  assert.equal(u.gruppen.liefer7, 2);
  assert.equal(u.gruppen.liefer19, 0.5);
  assert.equal(u.gruppen.service7, 0.79);
  assert.equal(u.gruppen.service19, 0.2);
  assert.equal(u.brutto19, 3.2);
  assert.equal(u.brutto7, 12.79);
  assert.equal(Ust.cent(u.brutto7) + Ust.cent(u.brutto19), Ust.cent(o.total));
  assert.deepEqual(u.unklar, []);
});

test('Abholung ohne Liefergebuehr, mit Rabatt anteilig; Dips folgen den Pizzabroetchen', () => {
  const o = bestellung([pos('201 Pizzabrötchen', 10, 1, [{ name: '4× Knoblauch-Dip', price: 2 }]), pos('Sprite', 2.5)],
    { mode: 'abholung', deliveryFee: 0, discount: 1.25, total: 12.24 });
  const u = Ust.aufteilen(o, KARTE);
  assert.equal(u.gruppen.liefer7 + u.gruppen.liefer19, 0);
  assert.equal(u.gruppen.rabatt7, 1);
  assert.equal(u.gruppen.rabatt19, 0.25);
  assert.equal(Ust.cent(u.brutto7) + Ust.cent(u.brutto19), 1224);
  assert.equal(Ust.artText(o), 'Abholung');
  assert.deepEqual(u.unklar, []);
});

test('Gratis-Pizzabroetchen ab 25 €: 0 €, aendert die Aufteilung nicht', () => {
  const mit  = Ust.aufteilen(bestellung([pos('6 Pizza Salami', 20), pos('Coca Cola', 5), pos('Pizzabrötchen mit Käse (GRATIS)', 0)]), KARTE);
  const ohne = Ust.aufteilen(bestellung([pos('6 Pizza Salami', 20), pos('Coca Cola', 5)]), KARTE);
  assert.equal(mit.brutto7, ohne.brutto7);
  assert.equal(mit.brutto19, ohne.brutto19);
  assert.deepEqual(mit.unklar, []);
});

test('unbekannte Position: als Speise 7 %, steht in unklar', () => {
  const u = Ust.aufteilen(bestellung([pos('Wundertüte', 5)], { serviceFee: 0, total: 5 }), KARTE);
  assert.equal(u.brutto7, 5);
  assert.equal(u.unklar.length, 1);
  assert.equal(u.unklar[0].name, 'Wundertüte');
});

// ─── Kartentabelle gegen die Karte ────────────────────────────────

test('Kartentabelle deckt die Karte (index.html, Upsell, Extras mit Preis)', () => {
  const artikel = kartenArtikel();
  assert.ok(artikel.length > 150, `nur ${artikel.length} Artikel in index.html gefunden – Aufbau geaendert?`);
  const fehlt = [];
  for (const it of [...artikel, ...upsellArtikel()]) {
    const u = Ust.aufteilen(bestellung([pos(it.name, it.preis)]), KARTE);
    if (u.unklar.length) fehlt.push(it.name);
  }
  for (const e of extrasMitPreis()) {
    const u = Ust.aufteilen(bestellung([pos('6 Pizza Salami', 9, 1, [{ name: e, price: 1 }])]), KARTE);
    if (u.unklar.length) fehlt.push(`Extra "${e}"`);
  }
  assert.deepEqual(fehlt, [], 'Diese Artikel der Karte fehlen in ust-karte.json:\n' + fehlt.join('\n'));
});

test('Getraenke der Karte sind Getraenke (19 %), 0,33 l mit Kartenpreis in der Tabelle', () => {
  const getraenke = kartenArtikel().filter(it => it.getraenk);
  assert.equal(getraenke.length, 9);   // 5 × 0,33 l, 4 × 1,0 l
  for (const it of getraenke) {
    const a = Ust.finde(KARTE, it.name);
    assert.ok(a && a.art === 'getraenk', it.name);
    // 1,0-l-Flaschen heissen wie die Dose; die Tabelle fuehrt den Dosenpreis (Annahme in ust-karte.json)
    if (/0,33/.test(it.info)) assert.equal(Ust.preisAm(a.preis, TAG), it.preis, it.name);
  }
  assert.equal(Ust.finde(KARTE, 'Coca Cola 0,33 L').art, 'getraenk');   // Upsell vor der Kasse
});

test('Speisen der Karte sind keine Getraenke', () => {
  for (const it of kartenArtikel().filter(it => !it.getraenk)) assert.equal(Ust.finde(KARTE, it.name).art, 'speise', it.name);
  for (const it of upsellArtikel().filter(it => /Pizzabr/.test(it.name))) assert.equal(Ust.finde(KARTE, it.name).art, 'speise', it.name);
});

// ─── Seiten im Berichtsdokument ───────────────────────────────────

test('Seiten im Berichtsdokument: quer, hinten, danach wieder hoch', async () => {
  const ust = Ust.auswerten([bestellung([pos('6 Pizza Salami', 8)]), bestellung([pos('Sprite', 2.5)], { orderNum: 2 })], KARTE);
  const csv = Ust.csvUmsaetze(ust);
  assert.match(csv, /^﻿Nr\.;Datum;/);
  assert.match(csv, /Summe \(2 Bestellungen\)/);
  const formate = [];
  const pdf = await new Promise((resolve, reject) => {
    const doc = new PDFDocument({ margin: 50, size: 'A4' });   // wie generatePdf in server.js
    const teile = [];
    doc.on('data', c => teile.push(c));
    doc.on('end', () => resolve(Buffer.concat(teile)));
    doc.on('error', reject);
    doc.on('pageAdded', () => formate.push(doc.page.width > doc.page.height ? 'quer' : 'hoch'));
    doc.text('Monatsbericht');
    UstPdf.zeichnen(doc, ust, { laden: TABELLE.laden, monat: '2026-11' });
    doc.addPage();                                               // falls noch etwas folgt
    doc.end();
  });
  assert.deepEqual(formate, ['quer', 'hoch']);
  assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
  assert.equal((pdf.toString('latin1').match(/\/Type \/Page\b/g) || []).length, 3);
});
