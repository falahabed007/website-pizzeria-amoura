// Abrechnung fuer Wochen- und Monatsbericht (abrechnung.js).
// Laeuft ohne Datenbank und ohne .env: npm test
//
// Amoura: Grundgebuehr 150 €, Domain 20 €, SEPA-Mandat (GEBUEHREN_PER_SEPA = true in server.js).
// Bis 30.11.2026 alter Weg (Destination Charge), ab 01.12.2026 Direktzahlung aufs eigene
// Stripe-Konto (stripe-direkt.js). Die Tests decken nur alten Weg, gemischt (wie eine Woche
// ueber den Stichtag) und nur bar ab, ausserdem PayPal-Altbestellungen.
const test   = require('node:test');
const assert = require('node:assert/strict');
const A      = require('../abrechnung');

const FIX_MONAT = { sv: 0.99, grund: 150, domain: 20, perSepa: true };
const FIX_WOCHE = { sv: 0.99, perSepa: true };
const bar    = (total, extra = {}) => ({ payment: 'bar', total, serviceFee: 0.99, ...extra });
const online = (total, extra = {}) => ({ payment: 'stripe', paymentStatus: 'paid', total, serviceFee: 0.99, ...extra });
const direkt = (total, gebuehrCent) => online(total, { stripeAccount: 'acct_amoura', stripeGebuehrCent: gebuehrCent });
const VERBOTEN = /Überweisung an Sie|Überweisung an den Laden|Offener Betrag|eingezogen oder ist an FlueVate/;
const alleTexte = a => [A.abrechnungMailZeilen(a), A.abrechnungOwnerText(a), A.bleibtErklaerung(a),
  A.svcRechnungText(a), A.stripeDirektGebText(a), ...Object.values(A.einzug(a))].join('\n');
const c = n => Math.round(n * 100);

// ─── Die Rechnung bis 30.11.2026 (stripe-direkt.js, Stand b252a49), nur zum Vergleich ─────
// "Ihnen bleiben" darf sich im Betrag nicht aendern.
function alteAbrechnung(orders, mitFixkosten) {
  const sv = 0.99, grund = 150, domain = 20;
  const istDirekt = o => !!o && o.payment === 'stripe' && !!o.stripeAccount;
  const pauschale = o => Math.round(((o.total || 0) * 0.015 + 0.25) * 100) / 100;
  const direktL = orders.filter(istDirekt);
  const rest    = orders.filter(o => !istDirekt(o));
  const summe   = (liste, f) => Math.round(liste.reduce((s, o) => s + f(o), 0) * 100) / 100;
  const onl = rest.filter(o => o.payment === 'stripe');
  const lad = rest.filter(o => o.payment !== 'stripe');
  const a = {
    umsatzOnline: summe(onl, o => o.total || 0), umsatzLaden: summe(lad, o => o.total || 0),
    svc: summe(rest, o => o.serviceFee || sv), stripeGeb: summe(onl, pauschale),
    grund: mitFixkosten ? grund : 0, domain: mitFixkosten ? domain : 0,
  };
  a.brutto = a.umsatzOnline + a.umsatzLaden;
  a.bleibt = a.brutto - (a.grund + a.domain + a.svc + a.stripeGeb);
  if (direktL.length) {
    const bekannt = direktL.filter(o => Number.isInteger(o.stripeGebuehrCent) && o.stripeGebuehrCent >= 0);
    const umsatzDirekt = summe(direktL, o => o.total || 0);
    const stripeGebDirekt = Math.round(bekannt.reduce((s, o) => s + o.stripeGebuehrCent, 0)) / 100;
    a.brutto += umsatzDirekt;
    a.bleibt += umsatzDirekt - stripeGebDirekt - summe(direktL, o => o.serviceFee || sv);
  }
  return a;
}

// Deterministischer Zufall, damit ein Fehlschlag reproduzierbar ist
function zufall(seed) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32); }
function bestellungen(r, n, direktAnteil) {
  const arten = ['bar', 'stripe', 'paypal', 'karte'];
  return Array.from({ length: n }, () => {
    const payment = arten[Math.floor(r() * arten.length)];
    const o = { payment, total: Math.round((5 + r() * 80) * 100) / 100 };
    if (r() < 0.1) o.serviceFee = 0;           // 0 faellt wie bisher auf 0,99 zurueck
    else if (r() < 0.8) o.serviceFee = 0.99;
    if (payment === 'stripe' && r() < direktAnteil) {
      o.stripeAccount = 'acct_amoura';
      if (r() < 0.7) o.stripeGebuehrCent = Math.round(o.total * 1.5 + 25);
    }
    return o;
  });
}

test('nur alter Weg + bar (November): Stripe behaelt nur Servicegebuehr + Pauschale der Online-Bestellungen', () => {
  // Online 40,00 €: Pauschale 0,60 + 0,25 = 0,85 €; Online 25,99 €: 0,38985 + 0,25 = 0,64 €
  const orders = [bar(30), bar(12.5), online(40), online(25.99)];
  const a = A.berichtAbrechnung(orders, FIX_MONAT);
  assert.equal(a.nLaden, 2);
  assert.equal(a.nAlt, 2);
  assert.equal(a.nDirekt, 0);
  assert.equal(a.umsatzLaden, 42.5);
  assert.equal(a.umsatzAlt, 65.99);
  assert.equal(a.brutto, 108.49);
  assert.equal(a.svcAlt, 1.98);
  assert.equal(a.stripeGebAlt, 1.49);
  assert.equal(a.auszahlungStripe, 62.52);             // 65,99 − 1,98 − 1,49
  assert.equal(a.svcRechnung, 1.98);                    // nur die Barbestellungen
  assert.equal(a.perRechnung, 171.98);                  // 150 + 20 + 2 × 0,99
  assert.equal(a.fluevate, 173.96);                     // alle Servicegebuehren + Fixkosten
  assert.equal(a.bleibt, -66.96);                       // 108,49 − 173,96 − 1,49
  assert.equal(a.bleibt, Math.round((a.umsatzLaden + a.auszahlungStripe - a.perRechnung) * 100) / 100);
  assert.equal(A.svcRechnungText(a), 'Servicegebühr Bar / EC-Karte  (2 × 0,99 €)');
  assert.equal(A.bleibtErklaerung(a), 'Kasse 42,50 € + von Stripe ausgezahlt 62,52 € – Lastschrift FlueVate 171,98 €');
  assert.match(A.abrechnungMailZeilen(a), /Von Stripe an Sie ausgezahlt/);
  assert.doesNotMatch(A.abrechnungMailZeilen(a), /Stripe-Konto/);
});

test('nur alter Weg: Rechnungsblock nur Grundgebuehr und Domain', () => {
  const a = A.berichtAbrechnung([online(20), online(30)], FIX_MONAT);
  assert.equal(a.nRechnung, 0);
  assert.equal(a.svcRechnung, 0);
  assert.equal(a.perRechnung, 170);
  assert.equal(a.auszahlungStripe, Math.round((50 - 1.98 - 0.55 - 0.7) * 100) / 100);
  assert.equal(a.bleibt, Math.round((a.auszahlungStripe - 170) * 100) / 100);
});

test('gemischt alter Weg + Direktzahlung (Woche ueber den 01.12.): echte Stripe-Gebuehr, Servicegebuehr per Lastschrift', () => {
  const orders = [bar(20), online(30), direkt(50, 100), direkt(10, null)];
  const a = A.berichtAbrechnung(orders, FIX_MONAT);
  assert.equal(a.nAlt, 1);
  assert.equal(a.nDirekt, 2);
  assert.equal(a.nOnline, 3);
  assert.equal(a.umsatzDirekt, 60);
  assert.equal(a.stripeGebDirekt, 1);                   // nur gespeicherte Werte
  assert.equal(a.nStripeGebUnbekannt, 1);
  assert.equal(a.verbleibtDirekt, 59);
  assert.equal(a.svcAlt, 0.99);
  assert.equal(a.svcDirekt, 1.98);
  assert.equal(a.nRechnung, 3);                         // bar + zwei Direktzahlungen
  assert.equal(a.svcRechnung, 2.97);
  assert.equal(a.perRechnung, 172.97);
  assert.equal(a.auszahlungStripe, Math.round((30 - 0.99 - 0.7) * 100) / 100);
  assert.equal(a.bleibt, Math.round((a.umsatzLaden + a.auszahlungStripe + a.verbleibtDirekt - a.perRechnung) * 100) / 100);
  assert.equal(A.svcRechnungText(a), 'Servicegebühr Bar / EC-Karte und Ihr Stripe-Konto  (3 × 0,99 €)');
  assert.match(A.stripeDirektGebText(a), /1 von 2 Zahlungen noch ohne Betrag/);
  assert.match(A.bleibtErklaerung(a), /\+ Stripe-Konto 59,00 €/);
  assert.match(A.abrechnungMailZeilen(a), /Verbleibt auf Ihrem Stripe-Konto/);
  assert.match(A.abrechnungOwnerText(a), /Direktzahlung \(Stripe-Konto des Ladens\):<\/b> 2 Zahlungen/);
});

test('gemischt, von Hand nachgerechnet (Beispiel aus stripe-direkt.test.js, neue Aufteilung)', () => {
  const orders = [
    { payment: 'bar',    total: 20.99, serviceFee: 0.99 },
    { payment: 'stripe', total: 30.99, serviceFee: 0.99 },                                   // alt
    { payment: 'stripe', total: 40.99, serviceFee: 0.99, stripeAccount: 'acct_d', stripeGebuehrCent: 86 },
    { payment: 'stripe', total: 10.99, serviceFee: 0.99, stripeAccount: 'acct_d' },          // Gebuehr noch unbekannt
  ];
  const a = A.berichtAbrechnung(orders, FIX_MONAT);
  assert.equal(a.brutto, 103.96);
  assert.equal(a.stripeGebAlt, 0.71);                   // 30,99 × 1,5 % + 0,25
  assert.equal(a.auszahlungStripe, 29.29);              // 30,99 − 0,99 − 0,71
  assert.equal(a.verbleibtDirekt, 51.12);               // 51,98 − 0,86
  assert.equal(a.perRechnung, 172.97);                  // 150 + 20 + 3 × 0,99
  assert.equal(a.bleibt, -71.57);                       // wie bisher: 103,96 − 173,96 − 0,71 − 0,86
  assert.equal(a.bleibt, alteAbrechnung(orders, true).bleibt.toFixed(2) * 1);
});

test('nur Direktzahlung (Dezember): kein Block fuer den alten Weg, alle Servicegebuehren per Lastschrift', () => {
  const a = A.berichtAbrechnung([direkt(40, 85), direkt(25.5, 63)], FIX_MONAT);
  assert.equal(a.nAlt, 0);
  assert.equal(a.svcRechnung, 1.98);
  assert.equal(a.perRechnung, 171.98);
  assert.equal(A.svcRechnungText(a), 'Servicegebühr  (2 × 0,99 €)');
  assert.doesNotMatch(A.abrechnungMailZeilen(a), /Von Stripe an Sie ausgezahlt/);
  assert.equal(A.stripeDirektGebText(a), 'Stripe-Gebühr  (laut Stripe)');
});

test('nur bar: Grundgebuehr, Domain und alle Servicegebuehren per Rechnung und Lastschrift', () => {
  const orders = Array.from({ length: 18 }, () => bar(30));
  const a = A.berichtAbrechnung(orders, FIX_MONAT);
  assert.equal(a.brutto, 540);
  assert.equal(a.nAlt + a.nDirekt, 0);
  assert.equal(a.svcRechnung, 17.82);
  assert.equal(a.perRechnung, 187.82);
  assert.equal(a.stripeGeb, 0);
  assert.equal(a.bleibt, 352.18);
  assert.equal(A.svcRechnungText(a), 'Servicegebühr  (18 × 0,99 €)');
  assert.equal(A.bleibtErklaerung(a), 'Kasse 540,00 € – Lastschrift FlueVate 187,82 €');
});

test('Wochenbericht: ohne Grundgebuehr und Domain', () => {
  const a = A.berichtAbrechnung([bar(20), bar(30)], FIX_WOCHE);
  assert.equal(a.grund, 0);
  assert.equal(a.domain, 0);
  assert.equal(a.perRechnung, 1.98);
  assert.equal(a.bleibt, 48.02);
});

test('PayPal-Altbestellungen und EC-Karte zaehlen wie bisher zur Kasse, Servicegebuehr per Rechnung', () => {
  const orders = [{ payment: 'paypal', total: 25, serviceFee: 0.99 }, { payment: 'karte', total: 15, serviceFee: 0.99 }, online(20)];
  const a = A.berichtAbrechnung(orders, FIX_WOCHE);
  assert.equal(a.nLaden, 2);
  assert.equal(a.umsatzLaden, 40);
  assert.equal(a.nAlt, 1);
  assert.equal(a.nRechnung, 2);
  assert.equal(a.svcRechnung, 1.98);
  // Bar oder PayPal mit stripeAccount ist keine Direktzahlung
  const b = A.berichtAbrechnung([bar(10, { stripeAccount: 'acct_x' }), { payment: 'paypal', total: 10, stripeAccount: 'acct_x' }], FIX_WOCHE);
  assert.equal(b.nDirekt, 0);
  assert.equal(b.nLaden, 2);
});

test('"Ihnen bleiben" centgenau wie bisher (500 Zufallsmonate, mit und ohne Direktzahlung)', () => {
  const r = zufall(42);
  for (let i = 0; i < 500; i++) {
    const orders = bestellungen(r, Math.floor(r() * 120), i % 2 ? 0.6 : 0);
    for (const mitFix of [true, false]) {
      const neu = A.berichtAbrechnung(orders, mitFix ? FIX_MONAT : FIX_WOCHE);
      const alt = alteAbrechnung(orders, mitFix);
      assert.equal(c(neu.bleibt), c(alt.bleibt));
      assert.equal(c(neu.brutto), c(alt.brutto));
      // und die Aufschluesselung geht auf: Kasse + Auszahlung + Stripe-Konto − Rechnung FlueVate
      assert.equal(c(neu.bleibt), c(neu.umsatzLaden) + c(neu.auszahlungStripe) + c(neu.verbleibtDirekt) - c(neu.perRechnung));
    }
  }
});

test('Pauschale wie appFee im Checkout (Cent)', () => {
  for (const total of [9.99, 17.49, 30.99, 33.33, 100, 0.5]) {
    const appFeeOhneSvc = Math.round((total * 0.015 + 0.25) * 100);
    assert.equal(A.stripePauschaleCent({ total }), appFeeOhneSvc);
  }
  assert.equal(A.stripePauschaleCent({}), 25);
});

test('SEPA-Mandat: Wortlaut per Rechnung und SEPA-Lastschrift, nirgends Ueberweisung oder offener Betrag', () => {
  for (const orders of [[bar(10)], [bar(10), online(20)], [bar(10), online(20), direkt(30, 70)], [online(20)]]) {
    const a = A.berichtAbrechnung(orders, FIX_MONAT);
    const t = alleTexte(a);
    assert.doesNotMatch(t, VERBOTEN);
    assert.equal(A.einzug(a).block, 'GEBÜHREN FLUEVATE – PER RECHNUNG UND SEPA-LASTSCHRIFT');
    assert.equal(A.einzug(a).summe, 'Wird per Rechnung und SEPA-Lastschrift eingezogen');
    assert.match(A.abrechnungMailZeilen(a), /Gebühren FlueVate per Rechnung und SEPA-Lastschrift/);
    assert.match(A.abrechnungOwnerText(a), /Per Rechnung und SEPA-Lastschrift einziehen/);
  }
});

test('Bestellung ohne eigene Servicegebuehr zaehlt mit der Standardgebuehr (wie bisher)', () => {
  const a = A.berichtAbrechnung([{ payment: 'bar', total: 10 }], FIX_WOCHE);
  assert.equal(a.svc, 0.99);
});
