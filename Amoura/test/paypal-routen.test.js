// PayPal-Routen in server.js, gestartet im Kindprozess ohne .env und ohne Datenbank
// (testhilfe/). PayPal ist entweder nicht eingerichtet (fetch gesperrt) oder wird
// vorgetaeuscht (PAYPAL_ATTRAPPE). Nie eine Anfrage an das echte PayPal oder Stripe. npm test
const test   = require('node:test');
const assert = require('node:assert/strict');
const { starteServer } = require('../testhilfe/server-probe');

const KUNDE = { first: 'Max', last: 'Muster', email: 'max@example.org', phone: '0123', street: 'Weg', house: '1', city: 'Beckum' };
const GRATIS = 'Pizzabrötchen mit Käse (GRATIS)';
// So schickt index.html eine Online-Bestellung (redirectToOnlinePayment)
function rumpf(extra = {}) {
  return { items: [{ name: 'Pizza Margherita', price: 8.5, qty: 2, extraDetails: [], note: '' },
                   { name: 'Cola', price: 2.5, qty: 1, extraDetails: [], note: '' }],
           subtotal: 1, deliveryFee: 2.5, serviceFee: 0, total: 1.00,     // Betraege vom Gast: werden ignoriert
           mode: 'lieferung', note: 'klingeln', coupon: null, customer: KUNDE, ...extra };
}
const post = (s, pfad, body, admin = false) => s.holen(pfad, { method: 'POST', admin, body: JSON.stringify(body) });

// Bestellungen, die schon die Stripe-Route dieses Standorts serverseitig ablehnt
const UNGUELTIG = [
  ['negativer Preis',          { items: [{ name: 'Pizza', price: -5, qty: 1 }] }],
  ['Menge 0',                  { items: [{ name: 'Pizza', price: 9, qty: 0 }] }],
  ['unbekannter 0-€-Artikel',  { items: [{ name: 'Pizza', price: 9, qty: 1 }, { name: 'Cola', price: 0, qty: 1 }] }],
  ['zwei Gratis-Gaben',        { items: [{ name: 'Pizza', price: 30, qty: 1 }, { name: GRATIS, price: 0, qty: 1 },
                                         { name: 'Pizza Margherita (groß) 🎁', price: 0, qty: 1 }] }],
  ['Aktion unter 25 €',        { items: [{ name: 'Pizza', price: 20, qty: 1 }, { name: GRATIS, price: 0, qty: 1 }] }],
  ['Stempel ohne Anmeldung',   { items: [{ name: 'Pizza', price: 20, qty: 1 }, { name: 'Pizza Margherita (groß) 🎁', price: 0, qty: 1 }] }],
];

test('ohne PayPal-Werte: paypal:false, alle PayPal-Routen lehnen ab, keine Anfrage nach aussen', async () => {
  const s = await starteServer();
  try {
    const c = await s.holen('/api/config', { admin: false });
    assert.equal(c.json.paypal, false);
    assert.deepEqual(Object.keys(c.json), ['whatsapp', 'serviceFee', 'deliveryCities', 'paypal']);
    const o = await post(s, '/api/create-paypal-order', rumpf());
    assert.equal(o.status, 503); assert.equal(o.json.paypal, false); assert.ok(!o.json.url);
    assert.equal((await post(s, '/api/paypal-capture', { paypalOrderId: 'ABCDEF123' })).status, 503);
    assert.equal((await post(s, '/api/paypal-webhook', { event_type: 'PAYMENT.CAPTURE.COMPLETED' })).status, 503);
    assert.equal((await s.holen('/api/admin/paypal', { admin: false })).status, 401);
    const st = await s.holen('/api/admin/paypal');
    assert.equal(st.status, 200);
    assert.equal(st.json.modus, 'aus'); assert.equal(st.json.fuerGaesteSichtbar, false);
    assert.match(s.log, /PayPal nicht eingerichtet/);
    assert.ok(!s.log.includes('FETCH-GESPERRT') && !s.log.includes('GESPEICHERT'), s.log);
  } finally { s.stop(); }
});

test('Schluessel ohne PAYPAL_ENV=live: Warnzeile, paypal:false, keine Anfrage, Status ohne Geheimnisse', async () => {
  const env = { PAYPAL_CLIENT_ID: 'FANTASIE-ID-1234', PAYPAL_CLIENT_SECRET: 'FANTASIE-GEHEIM-5678' };
  for (const PAYPAL_ENV of [undefined, 'sandbox', 'Live']) {
    const s = await starteServer({ env: { ...env, ...(PAYPAL_ENV ? { PAYPAL_ENV } : {}) } });
    try {
      assert.equal((await s.holen('/api/config', { admin: false })).json.paypal, false);
      assert.equal((await post(s, '/api/create-paypal-order', rumpf())).status, 503);
      assert.equal((await post(s, '/api/paypal-capture', { paypalOrderId: 'ABCDEF123' })).status, 503);
      const st = await s.holen('/api/admin/paypal');
      assert.equal(st.status, 200);
      assert.ok(!st.text.includes('FANTASIE'), st.text);
      assert.match(s.log, /PAYPAL_ENV ist nicht "live"/);
      assert.ok(!s.log.includes('FETCH-GESPERRT'), s.log);
    } finally { s.stop(); }
  }
});

test('PayPal vorgetaeuscht: paypal:true, Betrag vom Server, dieselben Pruefungen wie create-stripe-checkout', async () => {
  const s = await starteServer({ env: { PAYPAL_ATTRAPPE: '1', PAYPAL_ENV: 'live',
    PAYPAL_CLIENT_ID: 'FANTASIE-ID-1234', PAYPAL_CLIENT_SECRET: 'FANTASIE-GEHEIM-5678' } });
  try {
    // Webhook wird beim Start sichergestellt (in der Attrappe schon vorhanden)
    for (let i = 0; i < 50 && !s.log.includes('PayPal wird angeboten'); i++) await new Promise(r => setTimeout(r, 100));
    assert.equal((await s.holen('/api/config', { admin: false })).json.paypal, true);
    assert.match(s.log, /https:\/\/api\.pizzeria-amoura\.de\/api\/paypal-webhook/);

    const anlegen = () => (s.log.match(/PAYPAL-ATTRAPPE POST \/v2\/checkout\/orders/g) || []).length;
    // Zeile fuer Zeile wie Stripe: dieselbe Antwort (Status und Text) wie create-stripe-checkout.
    // Stripe ist hier nicht eingerichtet; die Pruefungen laufen dort vor jedem Stripe-Aufruf.
    for (const [was, extra] of UNGUELTIG) {
      const p = await post(s, '/api/create-paypal-order', rumpf(extra));
      const st = await post(s, '/api/create-stripe-checkout', rumpf(extra));
      assert.ok(p.status === 400 || p.status === 401, `${was}: ${p.status} ${p.text}`);
      assert.equal(p.status, st.status, `${was}: PayPal ${p.status}, Stripe ${st.status}`);
      assert.equal(p.json.message, st.json.message, was);
    }
    // Zusaetzlich zu Stripe, vor PayPal: Kundendaten, leerer Warenkorb, ungueltige Art
    assert.equal((await post(s, '/api/create-paypal-order', rumpf({ customer: undefined }))).status, 400);
    assert.equal((await post(s, '/api/create-paypal-order', rumpf({ items: [] }))).status, 400);
    assert.equal((await post(s, '/api/create-paypal-order', rumpf({ mode: 'drohne' }))).status, 400);
    assert.equal(anlegen(), 0, 'PayPal darf vor bestandenen Pruefungen nicht gefragt werden');

    const o = await post(s, '/api/create-paypal-order', rumpf());
    assert.equal(o.status, 200, o.text);
    assert.match(o.json.url, /^https:\/\/www\.paypal\.com\//);
    assert.equal(anlegen(), 1);
    const pp = JSON.parse(s.log.match(/PAYPAL-ATTRAPPE POST \/v2\/checkout\/orders (\{.*\})/)[1]);
    assert.equal(pp.purchase_units[0].amount.value, '22.99');          // 19,50 + 2,50 Liefergebuehr + 0,99 (nicht 1,00)
    assert.equal(pp.purchase_units[0].custom_id, String(o.json.orderNum));
    const ctx = pp.payment_source.paypal.experience_context;
    assert.equal(ctx.brand_name, 'Pizzeria Amoura');
    assert.match(ctx.return_url, /^https:\/\/pizzeria-amoura\.de\?order=\d+&t=[\w-]+&paypal=1$/);
    assert.equal(ctx.cancel_url, 'https://pizzeria-amoura.de?payment=cancelled&paypal=1');
    const gespeichert = JSON.parse(s.log.match(/GESPEICHERT Order (\{.*\})/)[1]);
    assert.equal(gespeichert.payment, 'paypal');
    assert.equal(gespeichert.status, 'awaiting_payment');
    assert.equal(gespeichert.paymentStatus, 'pending');
    assert.equal(gespeichert.paypalOrderId, 'PPATTRAPPE123');
    assert.equal(gespeichert.subtotal, 19.5);
    assert.equal(gespeichert.serviceFee, 0.99);
    assert.equal(gespeichert.total, 22.99);
    assert.equal(gespeichert.stampRewardPending, false);

    // Aktions-Gratisartikel ab 25 € wie bei Stripe erlaubt
    const aktion = rumpf({ items: [{ name: 'Familienpizza', price: 26, qty: 1 }, { name: GRATIS, price: 0, qty: 1 }], deliveryFee: 0, mode: 'abholung' });
    const r = await post(s, '/api/create-paypal-order', aktion);
    assert.equal(r.status, 200, r.text);
    const alle = [...s.log.matchAll(/PAYPAL-ATTRAPPE POST \/v2\/checkout\/orders (\{.*\})/g)];
    assert.equal(JSON.parse(alle[1][1]).purchase_units[0].amount.value, '26.99');
    assert.ok(!s.log.includes('FETCH-GESPERRT'), s.log);
  } finally { s.stop(); }
});
