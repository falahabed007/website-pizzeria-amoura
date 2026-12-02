// Gratis-Regeln (aktion.js): Pizzabrötchen immer, 1,0L-Getränk im Dezember 2026.
// Läuft ohne Datenbank und ohne .env: npm test
const test   = require('node:test');
const assert = require('node:assert/strict');
const fs     = require('node:fs');
const path   = require('node:path');
const {
  PROMO_FREE_NAME, DEZEMBER_GETRAENKE, PROMO_MIN_SUBTOTAL, STAMP_REWARD_NAME,
  aktionsNameGueltig, classifyFreebies,
} = require('../aktion');

// Berliner Zeit im Winter = UTC+1
const berlin = s => new Date(s + '+01:00');
const COLA   = 'Coca Cola 1 Liter (GRATIS)';
const gratis = (name, qty = 1) => ({ name, price: 0, qty });
const pizza  = { name: '14 Pizza Salami', price: 25, qty: 1 };

test('Namen: genau vier Getränke, alle mit 1,0L und (GRATIS)', () => {
  assert.deepEqual(DEZEMBER_GETRAENKE, [
    'Coca Cola 1 Liter (GRATIS)', 'Coca Cola light 1 Liter (GRATIS)', 'Fanta 1 Liter (GRATIS)', 'Sprite 1 Liter (GRATIS)',
  ]);
  assert.equal(PROMO_FREE_NAME, 'Pizzabrötchen mit Käse (GRATIS)');
  assert.equal(PROMO_MIN_SUBTOTAL, 25);
});

test('Namen: zeichengleich in index.html', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  for (const n of [PROMO_FREE_NAME, ...DEZEMBER_GETRAENKE]) assert.ok(html.includes(`'${n}'`), n);
});

test('30.11. 23:59 Berlin: Getränk noch nicht gültig', () => {
  for (const n of DEZEMBER_GETRAENKE) assert.equal(aktionsNameGueltig(n, berlin('2026-11-30T23:59:59')), false, n);
  assert.throws(() => classifyFreebies([pizza, gratis(COLA)], 25, berlin('2026-11-30T23:59:59')), /Ungültiger Gratis-Artikel/);
});

test('1.12. 00:00 Berlin: Getränk gültig', () => {
  for (const n of DEZEMBER_GETRAENKE) assert.equal(aktionsNameGueltig(n, berlin('2026-12-01T00:00:00')), true, n);
  assert.deepEqual(classifyFreebies([pizza, gratis(COLA)], 25, berlin('2026-12-01T00:00:00')),
    { hasStampReward: false, hasPromo: true });
});

test('30.11. 23:00 UTC ist schon 1.12. 00:00 Berlin', () => {
  assert.equal(aktionsNameGueltig(COLA, new Date('2026-11-30T23:00:00Z')), true);
  assert.equal(aktionsNameGueltig(COLA, new Date('2026-11-30T22:59:59Z')), false);
});

test('31.12. 23:59 Berlin: Getränk gültig', () => {
  for (const n of DEZEMBER_GETRAENKE) assert.equal(aktionsNameGueltig(n, berlin('2026-12-31T23:59:59')), true, n);
});

test('1.1. 03:59 Berlin: Getränk im Nachlauf noch gültig', () => {
  assert.equal(aktionsNameGueltig(COLA, berlin('2027-01-01T03:59:59')), true);
  assert.doesNotThrow(() => classifyFreebies([pizza, gratis('Sprite 1 Liter (GRATIS)')], 25, berlin('2027-01-01T03:59:59')));
});

test('1.1. 04:00 Berlin: Getränk abgelaufen', () => {
  for (const n of DEZEMBER_GETRAENKE) assert.equal(aktionsNameGueltig(n, berlin('2027-01-01T04:00:00')), false, n);
  assert.throws(() => classifyFreebies([pizza, gratis(COLA)], 25, berlin('2027-01-01T04:00:00')), /Ungültiger Gratis-Artikel/);
});

test('Pizzabrötchen immer gültig (vor, im und nach Dezember)', () => {
  for (const t of ['2026-11-30T12:00:00', '2026-12-15T12:00:00', '2027-01-01T04:00:00', '2027-06-01T12:00:00']) {
    assert.equal(aktionsNameGueltig(PROMO_FREE_NAME, berlin(t)), true, t);
    assert.doesNotThrow(() => classifyFreebies([pizza, gratis(PROMO_FREE_NAME)], 25, berlin(t)), t);
  }
});

test('unbekannter 0-€-Name abgelehnt', () => {
  const jetzt = berlin('2026-12-10T18:00:00');
  for (const n of ['Coca Cola', 'Coca Cola 0,33L (GRATIS)', 'Wasser 1 Liter (GRATIS)', 'coca cola 1 Liter (GRATIS)', 'Coca Cola 1 Liter (GRATIS) ']) {
    assert.throws(() => classifyFreebies([pizza, gratis(n)], 25, jetzt), /Ungültiger Gratis-Artikel/, n);
  }
});

test('zwei Gratis-Artikel abgelehnt', () => {
  const jetzt = berlin('2026-12-10T18:00:00');
  assert.throws(() => classifyFreebies([pizza, gratis(COLA), gratis('Fanta 1 Liter (GRATIS)')], 50, jetzt), /Nur eine Gratis-Gabe/);
  assert.throws(() => classifyFreebies([pizza, gratis(COLA), gratis(PROMO_FREE_NAME)], 50, jetzt), /Nur eine Gratis-Gabe/);
  assert.throws(() => classifyFreebies([pizza, gratis(COLA, 2)], 50, jetzt), /Nur eine Gratis-Gabe/);
});

test('unter 25 € abgelehnt, genau 25 € erlaubt', () => {
  const jetzt = berlin('2026-12-10T18:00:00');
  assert.throws(() => classifyFreebies([{ name: 'X', price: 24.99, qty: 1 }, gratis(COLA)], 24.99, jetzt), /Aktion nicht erfüllt/);
  assert.throws(() => classifyFreebies([{ name: 'X', price: 24.99, qty: 1 }, gratis(PROMO_FREE_NAME)], 24.99, jetzt), /Aktion nicht erfüllt/);
  assert.doesNotThrow(() => classifyFreebies([pizza, gratis(COLA)], 25, jetzt));
});

test('ohne Gratis-Artikel und Stempel-Prämie unverändert', () => {
  const jetzt = berlin('2026-12-10T18:00:00');
  assert.deepEqual(classifyFreebies([pizza], 25, jetzt), { hasStampReward: false, hasPromo: false });
  assert.deepEqual(classifyFreebies([{ name: STAMP_REWARD_NAME, price: 0, qty: 1 }], 0, jetzt),
    { hasStampReward: true, hasPromo: false });
});
