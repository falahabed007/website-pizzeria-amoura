// Berichte und Abrechnung mit PayPal (server.js: berichtAbrechnung, pdfAbrechnung,
// abrechnungMailZeilen, abrechnungOwnerText; Rechnung in stripe-direkt.js, unveraendert).
// PayPal ist eine eigene Gruppe "PayPal (Ihr PayPal-Konto)", nie Bar / EC-Karte, gerechnet
// wie bar. Ohne PayPal bleibt alles centgenau und wortgleich wie auf origin/main 4a1fa5d
// (testhilfe/abrechnung-vor-paypal.js) - vor UND nach dem Stichtag (Direct-Bestellungen).
// Ohne Datenbank: npm test
const test   = require('node:test');
const assert = require('node:assert/strict');
const fs     = require('fs');
const path   = require('path');
const { ausServer, definition } = require('../testhilfe/aus-server');
const vorPaypal = require('../testhilfe/abrechnung-vor-paypal');
const stripeDirekt = require('../stripe-direkt');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
const hilfen = { stripeDirekt, ...ausServer(['PDF_M', 'PDF_W', 'PDF_FT', 'PDF_SV', 'PDF_BASE', 'PDF_DOMAIN', 'pdfFmt', 'pdfTableRow']) };
hilfen.svcText = new Function('PDF_SV', 'pdfFmt', `${definition(SRC, 'svcText')}\nreturn svcText;`)(hilfen.PDF_SV, hilfen.pdfFmt);
const neu = (() => {
  const namen = ['berichtAbrechnung', 'pdfAbrechnung', 'stripeGebDirektText', 'direktHinweis', 'abrechnungMailZeilen', 'abrechnungOwnerText'];
  const parameter = Object.keys(hilfen);
  return new Function(...parameter, `${namen.map(n => definition(SRC, n)).join('\n')}\nreturn { ${namen.join(', ')} };`)(
    ...parameter.map(p => hilfen[p]));
})();
const alt = vorPaypal(hilfen);

// PDF-Attrappe: merkt sich jeden Text mit Position
function pdfText(funktion, a) {
  const log = [];
  const doc = { y: 100 };
  for (const m of ['font', 'fontSize', 'fillColor', 'rect', 'fill', 'save', 'restore', 'fillOpacity', 'moveTo', 'lineTo',
                   'strokeColor', 'lineWidth', 'stroke', 'addPage']) {
    doc[m] = () => doc;
  }
  doc.text = (t, x, y) => { log.push([String(t), x, y === undefined ? doc.y : y]); return doc; };
  funktion(doc, a);
  return log;
}

// Zufaellige, aber wiederholbare Bestellungen; ein Teil der Stripe-Bestellungen als Direct
// (nach dem Stichtag STRIPE_DIREKT_AB, stripeAccount gesetzt, Gebuehr teils bekannt)
function zufall(saat) { let s = saat; return () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648); }
function bestellungen(saat, zahlarten, direktAnteil) {
  const r = zufall(saat), n = Math.floor(r() * 40);
  return Array.from({ length: n }, () => {
    const svc = r() < 0.1 ? 0 : r() < 0.1 ? undefined : 0.99;
    const o = { payment: zahlarten[Math.floor(r() * zahlarten.length)],
                total: Math.round((4 + r() * 80) * 100) / 100, ...(svc === undefined ? {} : { serviceFee: svc }) };
    if (o.payment === 'stripe' && r() < direktAnteil) {
      o.stripeAccount = 'acct_direkt';
      if (r() < 0.7) o.stripeGebuehrCent = Math.round(o.total * 1.5 + 25);
    }
    return o;
  });
}
const cent = n => Math.round(n * 100);
const FAELLE = [];
for (let saat = 1; saat <= 300; saat++) for (const direkt of [0, 0.6]) for (const monat of [false, true]) FAELLE.push({ saat, direkt, monat });

test('Bericht ohne PayPal: Abrechnung, Mail- und PDF-Zeilen genau wie vorher (vor und nach dem Stichtag)', () => {
  for (const { saat, direkt, monat } of FAELLE) {
    const orders = bestellungen(saat, ['bar', 'stripe', 'karte'], direkt);
    const a = neu.berichtAbrechnung(orders, monat), b = alt.berichtAbrechnung(orders, monat);
    assert.deepEqual(a, b, `saat ${saat}`);                       // gleiche Felder, gleiche Gleitkommawerte
    assert.ok(!('nPaypal' in a));
    assert.equal(neu.abrechnungMailZeilen(a), alt.abrechnungMailZeilen(b));
    assert.equal(neu.abrechnungOwnerText(a), alt.abrechnungOwnerText(b));
    assert.deepEqual(pdfText(neu.pdfAbrechnung, a), pdfText(alt.pdfAbrechnung, b));
  }
  assert.equal(FAELLE.length, 1200);
});

test('Bericht mit PayPal: alle Summen und Gebuehren bleiben, nur Bar / EC-Karte wird ohne PayPal gezaehlt', () => {
  for (const { saat, direkt, monat } of FAELLE) {
    const orders = bestellungen(saat, ['bar', 'stripe', 'karte', 'paypal'], direkt);
    const pp = orders.filter(o => o.payment === 'paypal');
    const a = neu.berichtAbrechnung(orders, monat), b = alt.berichtAbrechnung(orders, monat);
    for (const f of ['n', 'nOnline', 'umsatzOnline', 'svc', 'stripeGeb', 'grund', 'domain', 'fluevate', 'gebuehren',
                     'brutto', 'bleibt', 'ueberweisung', 'offen', 'nDirekt', 'umsatzDirekt', 'svcDirekt', 'stripeGebDirekt',
                     'verbleibtDirekt', 'nStripeGebUnbekannt']) {
      assert.equal(a[f], b[f], `${f}, saat ${saat}`);            // wie vorher (PayPal stand dort unter Bar)
    }
    if (!pp.length) { assert.deepEqual(a, b); continue; }
    assert.equal(a.nPaypal, pp.length);
    assert.equal(cent(a.umsatzPaypal), cent(pp.reduce((s, o) => s + o.total, 0)));
    assert.equal(a.nLaden + a.nPaypal, b.nLaden);
    assert.equal(cent(a.umsatzLaden) + cent(a.umsatzPaypal), cent(b.umsatzLaden));
    // Bar / EC-Karte genau wie ohne die PayPal-Bestellungen
    const c = neu.berichtAbrechnung(orders.filter(o => o.payment !== 'paypal'), monat);
    assert.equal(a.nLaden, c.nLaden); assert.equal(cent(a.umsatzLaden), cent(c.umsatzLaden));
  }
});

test('Bericht mit PayPal: von Hand nachgerechnet (bar 20, PayPal 30, Stripe alt 50, Stripe direkt 40)', () => {
  const orders = [{ payment: 'bar', total: 20, serviceFee: 0.99 }, { payment: 'paypal', total: 30, serviceFee: 0.99 },
                  { payment: 'stripe', total: 50, serviceFee: 0.99 },
                  { payment: 'stripe', total: 40, serviceFee: 0.99, stripeAccount: 'acct_d', stripeGebuehrCent: 85 }];
  const a = neu.berichtAbrechnung(orders, true);                  // Monat: Grundgebuehr 150, Domain 20
  assert.equal(a.umsatzLaden, 20); assert.equal(a.nLaden, 1);
  assert.equal(a.umsatzPaypal, 30); assert.equal(a.nPaypal, 1);
  assert.equal(a.umsatzOnline, 50); assert.equal(a.umsatzDirekt, 40);
  assert.equal(cent(a.brutto), 14000);
  assert.equal(a.svc, 2.97);                                      // bar + PayPal + Stripe alt, wie bei bar
  assert.equal(a.svcDirekt, 0.99);                                // Direct: per SEPA
  assert.equal(a.stripeGeb, 1);                                   // 50 * 1,5 % + 0,25 nur alter Weg
  assert.equal(cent(a.fluevate), 17297);                          // 150 + 20 + 2,97
  assert.equal(a.ueberweisung, 0);
  assert.equal(cent(a.offen), 12397);                             // 172,97 + 1 - 50: nur aus Stripe, PayPal liegt beim Laden
  assert.equal(cent(a.bleibt), 14000 - 17297 - 100 - 85 - 99);
  const w = neu.berichtAbrechnung(orders.slice(0, 3), false);     // Woche, nur alter Weg
  assert.equal(cent(w.ueberweisung), 5000 - 100 - 297);
  assert.equal(w.offen, 0);
});

test('Bericht mit PayPal: eigene Zeilen "PayPal (Ihr PayPal-Konto)", nie unter Bar / EC-Karte oder Stripe', () => {
  const orders = [{ payment: 'bar', total: 20, serviceFee: 0.99 }, { payment: 'paypal', total: 30, serviceFee: 0.99 },
                  { payment: 'stripe', total: 50, serviceFee: 0.99 }];
  const a = neu.berichtAbrechnung(orders, false);
  const mail = neu.abrechnungMailZeilen(a);
  assert.match(mail, /Bar \/ EC-Karte in Ihrer Kasse<\/td><td[^>]*>20,00 €/);
  assert.match(mail, /PayPal \(Ihr PayPal-Konto, 1 Bestellungen, PayPal-Gebühren nicht enthalten\)<\/td><td[^>]*>30,00 €/);
  assert.match(neu.abrechnungOwnerText(a), /PayPal \(Ihr PayPal-Konto\):<\/b> 30,00 €/);
  const zeilen = pdfText(neu.pdfAbrechnung, a), pdf = zeilen.map(z => z[0]);
  assert.ok(pdf.includes('Bar / EC-Karte  (1 Bestellungen)'));
  assert.ok(pdf.includes('PayPal (Ihr PayPal-Konto)  (1 Bestellungen)'));
  assert.ok(pdf.includes('PAYPAL (IHR PAYPAL-KONTO) – LIEGT AUF IHREM PAYPAL-KONTO'));
  for (const z of zeilen.filter(z => /Bar|Kasse|Stripe/.test(z[0]))) assert.ok(!z[0].includes('30,00') || z[0].includes('PayPal'), z[0]);
});

test('Berichte: PayPal nirgends als Barzahlung, EC-Karte oder Stripe beschriftet (Tagesbericht, Bestellliste, Bon, Mails)', () => {
  const zahlung = SRC.match(/const zahlung {2}= (.*);/)[1];         // Tagesbericht je Bestellung
  assert.match(zahlung, /o\.payment==='paypal'\?'PayPal'/);
  assert.match(SRC, /drawGroup\('PayPal \(Ihr PayPal-Konto\)', '#003087', orders\.filter\(o => o\.payment === 'paypal'\)\)/);
  assert.match(SRC, /drawGroup\('Barzahlung', '#8b1d1d', orders\.filter\(o => o\.payment === 'bar'\)\)/);
  assert.match(SRC, /const totalBar {4}= orders\.filter\(o=>o\.payment==='bar'\)/);
  // Bar-Uebersicht (Servicegebuehren bar) nur bar: Wochenbericht, Monatsbericht, manueller Monatsbericht
  assert.equal((SRC.match(/barOrders(M)?\s*= orders\.filter\(o => o\.payment === 'bar'\)/g) || []).length, 3);
  // Bestaetigungs-, Restaurant- und Stornomail kannten PayPal schon
  assert.match(SRC, /order\.payment==='paypal'\?'💙 PayPal'/);
  assert.match(SRC, /order\.payment==='paypal'\?'PAYPAL'/);
  const bon = fs.readFileSync(path.join(__dirname, '..', 'printnode-helper.js'), 'utf8');
  assert.match(bon, /order\.payment === 'paypal' \? 'PayPal'/);
});
