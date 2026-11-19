const express    = require('express');
const mongoose   = require('mongoose');
const cors       = require('cors');
const Stripe     = require('stripe');
const { Resend } = require('resend'); // v2.0.1
const cron       = require('node-cron');
const PDFDocument = require('pdfkit');
const bcrypt     = require('bcryptjs');
const jwt        = require('jsonwebtoken');
const crypto     = require('crypto');
const { webBestellungAusRequest } = require('./bestellung');
const { kasseAnmerkung } = require('./kasse');
require('dotenv').config();

const app  = express();
const PORT = process.env.PORT || 3001;

// Stripe lazy – liest Key bei jedem Aufruf
function getStripe() {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) throw new Error('STRIPE_SECRET_KEY nicht gesetzt');
  return Stripe(key);
}

// Direct Charges auf dem eigenen Stripe-Konto des Ladens (STRIPE_DIREKT_KONTO).
// Ohne diese Variable bleibt alles wie bisher. Erklaerung in stripe-direkt.js.
const stripeDirekt = require('./stripe-direkt');

// ─── PayPal (REST v2, direkt auf das PayPal-Konto des Ladens) ────
// Unabhängig von Stripe: eigene ENV-Keys, eigene Endpunkte. Nur PAYPAL_ENV=live,
// die Sandbox wird nie angesprochen (frueher fiel der Code ohne PAYPAL_ENV=live auf
// die Sandbox zurueck, und die Routen waren ohne Schalter aufrufbar). Schalter,
// Abgleich, Webhook und Wachhund stehen in paypal-direkt.js (Vorlage Odi's Bowl
// Ahaus, Tests ohne Datenbank: test/paypal-direkt.test.js).
const PaypalDirekt = require('./paypal-direkt');
// Client lazy - liest die Variablen bei jedem Aufruf
function paypalClient() { return PaypalDirekt.erstelleClient({ env: process.env }); }
async function getPaypalAccessToken() { return paypalClient().token(); }
async function paypalApi(path, method, token, body) { return paypalClient().aufruf(path, method, token, body); }

// Oeffentliche Adresse DIESES Backends (dieselbe wie BACKEND_URL in index.html). Daraus
// baut der Server die PayPal-Webhook-Adresse <API_BASIS>/api/paypal-webhook
// (paypal-direkt.js: webhookAdresse). Bewusst nie aus Anfrage-Kopfzeilen abgeleitet.
// Ueberschreibbar mit PUBLIC_API_URL.
const API_BASIS = (process.env.PUBLIC_API_URL || '').trim() || 'https://api.pizzeria-amoura.de';
// Bestellseite (GitHub Pages): Rueckkehr- und Abbruch-Adresse der PayPal-Zahlung,
// dieselbe Adresse, die create-stripe-checkout fest eintraegt.
const PAYPAL_FRONTEND = 'https://pizzeria-amoura.de';

// Resend lazy – kein Crash beim Start wenn Key fehlt
function getResend() {
  const key = process.env.RESEND_API_KEY;
  if (!key) { console.warn('⚠️  RESEND_API_KEY fehlt – E-Mails werden nicht gesendet'); return null; }
  const resend = new Resend(key);
  // Alle Standorte teilen ein Resend-Konto (10 Mails pro Sekunde). Um 22:00 senden
  // alle zugleich ihre Berichte, am 31.10.2026 gingen so drei Monatsberichte verloren.
  // Bei rate_limit_exceeded deshalb kurz warten und erneut senden.
  const senden = resend.emails.send.bind(resend.emails);
  resend.emails.send = async (...args) => {
    for (let versuch = 1; ; versuch++) {
      const antwort = await senden(...args);
      if (antwort?.error?.name !== 'rate_limit_exceeded' || versuch >= 6) return antwort;
      await new Promise(r => setTimeout(r, 1000 * versuch + Math.random() * 1000));
    }
  };
  return resend;
}

// ─── CORS ────────────────────────────────────────────────────────
const allowedOrigins = [
  'https://pizzeria-amoura.de',
  'https://www.pizzeria-amoura.de',
];
app.use(cors({
  origin: function(origin, callback) {
    // Kein Origin = Postman / server-to-server / lokale Datei → erlauben
    if (!origin || origin === 'null') return callback(null, true);
    if (allowedOrigins.includes(origin)) return callback(null, origin);
    console.warn('CORS blockiert:', origin);
    return callback(new Error('CORS nicht erlaubt für: ' + origin));
  },
  methods: ['GET','POST','PATCH','DELETE','OPTIONS'],
  allowedHeaders: ['Content-Type','Authorization'],
  credentials: true
}));
// Preflight für alle Routen
app.options('*', cors());

// ─── Webhooks brauchen raw body (vor express.json) ───────────────
app.use('/api/stripe-webhook', express.raw({ type: 'application/json' }));
app.use(express.json());

// ─── Security-Header (ohne Extra-Dependency) ─────────────────────
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});

// ─── Statische HTML-Dateien (kein Cache) ─────────────────────────
const path = require('path');
app.use(express.static(path.join(__dirname), {
  etag: false,
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('.html')) {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    }
  }
}));

// ─── MongoDB ─────────────────────────────────────────────────────
mongoose.connect(process.env.MONGODB_URI)
  .then(() => console.log('✅ MongoDB verbunden'))
  .catch(err => console.error('❌ MongoDB:', err));

// ═══════════════════════════════════════════════════════════════
// SCHEMAS
// ═══════════════════════════════════════════════════════════════

const orderSchema = new mongoose.Schema({
  orderNum:             { type: Number, unique: true },
  mode:                 { type: String, enum: ['lieferung','abholung'], required: true },
  status:               { type: String, default: 'pending',
                          enum: ['awaiting_payment','pending','confirmed','preparing','ready','delivered','cancelled'] },
  payment:              { type: String, enum: ['bar','stripe','karte','paypal'], required: true }, // paypal: Altbestellungen
  paymentStatus:        { type: String, default: 'unpaid', enum: ['unpaid','paid','pending','refunded'] },
  source:               { type: String, default: 'web', enum: ['web','pos'] },
  stripeSessionId:      String,
  // Vom Wachhund nachgeholt, statt vom Webhook. Verhindert doppelten Alarm
  // und macht im Nachhinein sichtbar, dass die Zahlkette geklemmt hat.
  nachgeholt:          { type: Boolean, default: false },
  stripePaymentIntentId:String,
  // Nur bei Direct Charges gesetzt: das Stripe-Konto des Ladens, auf dem Sitzung,
  // Zahlung und Erstattung liegen. Jeder Stripe-Aufruf zu dieser Bestellung braucht
  // es als Option { stripeAccount }. Alte Bestellungen haben es nicht.
  stripeAccount:        String,
  // Echte Stripe-Gebuehr in Cent (nur Direct Charges), nach der Zahlung nachgelesen.
  // Fehlt sie, ist sie noch nicht bekannt; die Berichte schaetzen sie nicht.
  stripeGebuehrCent:    Number,
  paypalOrderId:        String,
  paypalCaptureId:      String,
  // PayPal-Zahlung nie bezahlt und vom Wachhund abgeschlossen (status cancelled, kein
  // Storno). Nur so markierte Bestellungen darf ein gerade noch durchgelaufener Einzug
  // wieder einbuchen (Wettlauf Rueckkehr/Aufraeumen, paypal-direkt.js).
  zahlungAbgelaufen:    Boolean,
  prepTime:             Number,
  cancelReason:         { type: String, default: '' },
  customer: {
    first: String, last: String, email: String,
    phone: String, city: String, street: String, house: String
  },
  items:       [{ name: String, price: Number, qty: Number, note: String, extraDetails: [{ name: String, price: Number }] }],
  subtotal:    Number,
  deliveryFee: { type: Number, default: 0 },
  serviceFee:  { type: Number, default: 0.99 },
  total:       Number,
  note:        String,
  coupon:      String,
  userId:      { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  // Online-Zahlung: Stempel-Prämie erst bei Zahlungseingang verbuchen (genau einmal)
  // Zugriffsschluessel fuer die Statusabfrage des Kunden. Bewusst nicht die _id:
  // deren Zufallsteil ist pro Serverprozess konstant und damit ratbar.
  statusToken: { type: String, index: true,
                 default: () => crypto.randomBytes(9).toString('base64url') },
  stampRewardPending:  { type: Boolean, default: false },
  stampRewardConsumed: { type: Boolean, default: false },
}, { timestamps: true });

const Order = mongoose.model('Order', orderSchema);

const counterSchema = new mongoose.Schema({ _id: String, seq: Number });
const Counter = mongoose.model('Counter', counterSchema);

const availabilitySchema = new mongoose.Schema({
  itemName:  { type: String, required: true, unique: true },
  available: { type: Boolean, default: false }
}, { timestamps: true });
const Availability = mongoose.model('Availability', availabilitySchema);

const settingsSchema = new mongoose.Schema({
  _id:            String,
  mode:           { type: String, default: 'online', enum: ['online','geschlossen','neutral'] },
  manualOverride: { type: Boolean, default: false },
  // Rückwärtskompatibilität
  isOpen:         { type: Boolean, default: true },
  // Nur im eigenen Eintrag _id 'paypal' (nie in 'restaurant'): der Webhook, den der
  // Server in der PayPal-App sichergestellt hat (paypal-direkt.js, erstelleWebhookVerwalter).
  // app ist eine Kennung aus der Client-ID (Hash), nicht die Client-ID selbst.
  paypalWebhook:  { type: new mongoose.Schema({
    id: String, url: String, app: String, ereignisse: [String], am: Date,
  }, { _id: false }), default: undefined },
});
const Settings = mongoose.model('Settings', settingsSchema);

const userSchema = new mongoose.Schema({
  email:    { type: String, required: true, unique: true, lowercase: true, trim: true },
  password: { type: String, required: true },
  first:    { type: String, required: true, trim: true },
  last:     { type: String, required: true, trim: true },
  phone:    { type: String, default: '' },
  addresses: [{
    label:  { type: String, default: 'Zuhause' },
    street: String,
    house:  String,
    city:   String,
    zip:    String,
  }],
  defaultAddress:  { type: Number, default: 0 },
  stampsRedeemed:  { type: Number, default: 0 },
}, { timestamps: true });
const User = mongoose.model('User', userSchema);

// ─── Counter ─────────────────────────────────────────────────────
async function getNextOrderNum() {
  const r = await Counter.findByIdAndUpdate('orderNum',
    { $inc: { seq: 1 } }, { new: true, upsert: true });
  return r.seq + 1000;
}

// ─── PayPal: nur direkt auf das PayPal-Konto des Ladens ──────────
// Je Laden nur ZWEI Werte: PAYPAL_CLIENT_ID und PAYPAL_CLIENT_SECRET der Live-App.
// Scharf geschaltet wird bewusst mit PAYPAL_ENV=live. Eingerichtet ist PayPal erst,
// wenn zusaetzlich die Probe-Anmeldung (Token holen) gelingt UND ein Webhook bekannt
// ist. Den stellt der Server selbst in der PayPal-App sicher (paypalWebhook unten) und
// merkt sich die ID in Settings('paypal'); PAYPAL_WEBHOOK_ID (von Hand) hat Vorrang.
// Probe: Erfolg 5 Minuten, Fehler 1 Minute zwischengespeichert, hoechstens 4 s, wirft nie.
// Zustand fuer den Betreiber: GET /api/admin/paypal. Vorher: fuer Gaeste unsichtbar
// (/api/config paypal:false), alle PayPal-Routen lehnen ab.
let paypalProbe = null;   // { ok, grund } der letzten Probe-Anmeldung, nur fuer die Statusauskunft
const paypalPruefer = PaypalDirekt.erstelleProbe({
  abrufen: async () => { await paypalClient().token(); paypalProbe = { ok: true }; return true; },
  melden:  e => { paypalProbe = { ok: false, grund: e.message };
                  console.warn('PayPal-Probe-Anmeldung fehlgeschlagen, PayPal aus:', e.message); },
});
const PAYPAL_WEBHOOK_ADRESSE = PaypalDirekt.webhookAdresse(API_BASIS);   // { url } oder { fehler }
const paypalWebhook = PaypalDirekt.erstelleWebhookVerwalter({
  env: process.env, client: paypalClient(), apiBasis: API_BASIS,
  // Eigener Eintrag _id 'paypal' in Settings, getrennt vom Laden-Zustand 'restaurant'
  ablage: {
    async lesen() { const s = await Settings.findById('paypal').lean(); return (s && s.paypalWebhook) || null; },
    async schreiben(w) {
      await Settings.updateOne({ _id: 'paypal' }, { $set: { paypalWebhook: w } }, { upsert: true, setDefaultsOnInsert: false });
    },
    async loeschen() { await Settings.updateOne({ _id: 'paypal' }, { $unset: { paypalWebhook: 1 } }); },
  },
});
async function paypalBereit() {
  paypalWebhook.anstossen();   // nur wenn faellig, im Hintergrund - die Anfrage wartet nie darauf
  return PaypalDirekt.paypalBereit({ env: process.env, istBereit: paypalPruefer, webhookId: paypalWebhook.id() });
}
// Woran es liegt, wenn PayPal aus ist (fuer die Logzeile beim Start)
function paypalAusGrund() {
  const w = paypalWebhook.zustand();
  if (!w.vorhanden) return `kein Webhook bekannt (${w.fehler || 'noch nicht sichergestellt'})`;
  if (paypalProbe && !paypalProbe.ok) return `Anmeldung bei PayPal scheitert (${paypalProbe.grund})`;
  return 'Probe-Anmeldung noch offen';
}
{
  const pk = PaypalDirekt.paypalKonfiguration(process.env);
  if (pk.zugang) {
    console.log(`💙 PayPal: Schluessel gesetzt, PAYPAL_ENV=live. Webhook ${pk.webhookVorgabe
      ? 'von Hand (PAYPAL_WEBHOOK_ID)'
      : 'wird sichergestellt: ' + (PAYPAL_WEBHOOK_ADRESSE.url || PAYPAL_WEBHOOK_ADRESSE.fehler)}`);
    paypalWebhook.sicherstellen()
      .then(() => paypalBereit())
      .then(ok => console.log(ok
        ? '💙 PayPal (live) eingerichtet: PayPal wird angeboten'
        : `⚠️  PayPal bleibt aus: ${paypalAusGrund()}. Zustand: GET /api/admin/paypal`))
      .catch(e => console.error('PayPal-Start:', e.message));
  } else if (pk.schluessel && !pk.live) {
    console.warn('⚠️  PayPal-Schluessel eingetragen, aber PAYPAL_ENV ist nicht "live": PayPal bleibt aus '
      + '(bewusster Schalter, es geht keine Anfrage an PayPal).');
  } else if (pk.teilweise) {
    console.warn(`⚠️  PayPal nur teilweise eingerichtet, es fehlt: ${pk.fehlend.join(', ')}. PayPal bleibt aus.`);
  } else {
    console.log('💙 PayPal nicht eingerichtet: wird nicht angeboten');
  }
}

// ─── Kasse: unbezahlte PayPal-Bestellungen nie zeigen ────────────
// Eine PayPal-Bestellung liegt vor der Zahlung als awaiting_payment in der Datenbank,
// eine nie bezahlte wird zu cancelled mit paymentStatus 'pending' (Wachhund). Beides
// gehoert weder in die Kasse noch in die Historie, auch nicht als Storno. Der Filter
// trifft NUR payment 'paypal' - fuer Stripe und bar liefern alle Abfragen genau das,
// was sie vorher geliefert haben (test/paypal-kasse.test.js).
// Jede Order-Abfrage einer /api/admin/-Route mit Bestelllisten nimmt ihn als erstes Feld.
const FUER_KASSE_PAYPAL = { $nor: [{ payment: 'paypal', paymentStatus: { $nin: ['paid', 'refunded'] } }] };

// ─── Admin Auth ───────────────────────────────────────────────────
function auth(req, res, next) {
  const h = req.headers.authorization;
  if (!h || !h.startsWith('Bearer ')) return res.status(401).json({ message: 'Nicht autorisiert' });
  try {
    const decoded = jwt.verify(h.split(' ')[1], process.env.JWT_SECRET);
    if (decoded.role !== 'admin') return res.status(401).json({ message: 'Keine Admin-Rechte' });
    req.admin = decoded;
    next();
  } catch {
    return res.status(401).json({ message: 'Token ungültig oder abgelaufen' });
  }
}

// ─── Customer Auth (JWT) ──────────────────────────────────────────
function customerAuth(req, res, next) {
  const auth = req.headers.authorization;
  if (!auth || !auth.startsWith('Bearer ')) {
    return res.status(401).json({ message: 'Nicht eingeloggt' });
  }
  try {
    req.user = jwt.verify(auth.split(' ')[1], process.env.JWT_SECRET);
    next();
  } catch {
    res.status(401).json({ message: 'Token abgelaufen oder ungültig' });
  }
}

// ═══════════════════════════════════════════════════════════════
// KUNDEN-AUTH ROUTES
// ═══════════════════════════════════════════════════════════════

app.post('/api/auth/register', async (req, res) => {
  try {
    const { email, password, first, last, phone } = req.body;
    if (!email || !password || !first || !last || !phone) {
      return res.status(400).json({ message: 'Alle Pflichtfelder ausfüllen' });
    }
    if (password.length < 6) {
      return res.status(400).json({ message: 'Passwort mindestens 6 Zeichen' });
    }
    const exists = await User.findOne({ email });
    if (exists) return res.status(409).json({ message: 'E-Mail bereits registriert' });

    const hash = await bcrypt.hash(password, 12);
    const user = await User.create({ email, password: hash, first, last, phone: phone || '' });
    const token = jwt.sign({ id: user._id, email: user.email }, process.env.JWT_SECRET, { expiresIn: '30d' });

    res.status(201).json({
      token,
      user: { id: user._id, email: user.email, first: user.first, last: user.last }
    });
  } catch (err) {
    console.error('Register Fehler:', err);
    res.status(500).json({ message: 'Registrierung fehlgeschlagen' });
  }
});

app.post('/api/auth/login', async (req, res) => {
  try {
    const { email, password } = req.body;
    const user = await User.findOne({ email });
    if (!user) return res.status(401).json({ message: 'Falsche E-Mail oder Passwort' });

    const valid = await bcrypt.compare(password, user.password);
    if (!valid) return res.status(401).json({ message: 'Falsche E-Mail oder Passwort' });

    const token = jwt.sign({ id: user._id, email: user.email }, process.env.JWT_SECRET, { expiresIn: '30d' });
    res.json({
      token,
      user: { id: user._id, email: user.email, first: user.first, last: user.last }
    });
  } catch (err) {
    console.error('Login Fehler:', err);
    res.status(500).json({ message: 'Login fehlgeschlagen' });
  }
});

app.get('/api/auth/me', customerAuth, async (req, res) => {
  try {
    const user = await User.findById(req.user.id).select('-password');
    if (!user) return res.status(404).json({ message: 'User nicht gefunden' });
    res.json(user);
  } catch {
    res.status(500).json({ message: 'Fehler' });
  }
});

app.patch('/api/auth/profile', customerAuth, async (req, res) => {
  try {
    const { first, last, phone, addresses, defaultAddress } = req.body;
    const update = {};
    if (first) update.first = first;
    if (last) update.last = last;
    if (phone !== undefined) update.phone = phone;
    if (addresses) update.addresses = addresses;
    if (defaultAddress !== undefined) update.defaultAddress = defaultAddress;

    const user = await User.findByIdAndUpdate(req.user.id, update, { new: true }).select('-password');
    res.json(user);
  } catch {
    res.status(500).json({ message: 'Profil-Update fehlgeschlagen' });
  }
});

app.patch('/api/auth/password', customerAuth, async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body;
    if (!newPassword || newPassword.length < 6) {
      return res.status(400).json({ message: 'Neues Passwort mindestens 6 Zeichen' });
    }
    const user = await User.findById(req.user.id);
    const valid = await bcrypt.compare(currentPassword, user.password);
    if (!valid) return res.status(401).json({ message: 'Aktuelles Passwort falsch' });

    user.password = await bcrypt.hash(newPassword, 12);
    await user.save();
    res.json({ message: 'Passwort geändert' });
  } catch {
    res.status(500).json({ message: 'Fehler beim Passwort ändern' });
  }
});

app.get('/api/account/orders', customerAuth, async (req, res) => {
  try {
    const orders = await Order.find({ userId: req.user.id })
      .sort({ createdAt: -1 })
      .limit(50)
      .select('orderNum status payment total items createdAt mode');
    res.json(orders);
  } catch {
    res.status(500).json({ message: 'Bestellhistorie konnte nicht geladen werden' });
  }
});

app.post('/api/account/reorder/:orderId', customerAuth, async (req, res) => {
  try {
    const original = await Order.findOne({ _id: req.params.orderId, userId: req.user.id });
    if (!original) return res.status(404).json({ message: 'Bestellung nicht gefunden' });

    res.json({
      items: original.items,
      mode: original.mode,
      note: original.note || ''
    });
  } catch {
    res.status(500).json({ message: 'Re-Order fehlgeschlagen' });
  }
});

app.get('/api/account/stamps', customerAuth, async (req, res) => {
  try {
    const info = await getStampInfo(req.user.id);
    res.json({ stamps: info.stamps, rewardsAvailable: info.rewardsAvailable, totalOrders: info.totalOrders });
  } catch {
    res.status(500).json({ message: 'Stempelkarte konnte nicht geladen werden' });
  }
});

// Einlösen = nur Berechtigung prüfen. Die tatsächliche Verbuchung (stampsRedeemed++)
// erfolgt serverseitig erst beim Aufgeben der Bestellung, die die Gratis-Margherita enthält.
app.post('/api/account/redeem-stamp', customerAuth, async (req, res) => {
  try {
    const info = await getStampInfo(req.user.id);
    if (info.rewardsAvailable <= 0) return res.status(400).json({ message: 'Keine Gratis-Pizza verfügbar' });
    res.json({ success: true });
  } catch {
    res.status(500).json({ message: 'Einlösen fehlgeschlagen' });
  }
});

// ═══════════════════════════════════════════════════════════════
// PUBLIC ROUTES
// ═══════════════════════════════════════════════════════════════

app.get('/api/health', (req, res) => res.json({
  status: 'ok', restaurant: 'Pizzeria Amoura', time: new Date(), build: 'monatsbericht-inhaber-cc-2026-10-15'
}));

// paypal: ob PayPal eingerichtet ist (Client-ID und Secret, PAYPAL_ENV=live, Webhook
// bekannt, Probe-Anmeldung gelingt), hoechstens 4 s und zwischengespeichert, wirft nie.
// Ohne PAYPAL_ENV=live geht dabei keine Anfrage an PayPal. Nur mit paypal:true zeigt
// die Bestellseite PayPal an. Die uebrigen Felder sind unveraendert.
app.get('/api/config', async (req, res) => {
  let paypal = false;
  try { paypal = (await paypalBereit()) === true; } catch { paypal = false; }
  res.json({
    whatsapp: process.env.WHATSAPP_NUMBER || '',
    serviceFee: 0.99,
    deliveryCities: {
      'Beckum':  { min: 20.00, fee: 2.50 },
      'Roland':  { min: 20.00, fee: 3.00 },
      'Vellern': { min: 20.00, fee: 3.00 },
    },
    paypal,
  });
});

// ── Stripe-Einrichtung fuer den Inhaber (nach Nordkirchen, 25.10.2026) ──
// Fester Link: /api/stripe/einrichten?t=<STRIPE_ONBOARDING_TOKEN>. Ziel ist das eigene
// Stripe-Konto des Ladens (STRIPE_DIREKT_KONTO); ohne das gibt es die Route nicht.
// Stripe-Onboarding-Links (Account Links) gelten nur Minuten, darum erzeugt jeder Aufruf
// einen frischen und leitet dorthin weiter. Ohne gueltigen Token gibt es nichts: Wer den
// Link oeffnet, kann die Bankverbindung des Ladens eintragen. Sind alle Angaben bei
// Stripe, zeigt er nur noch den Stand.
app.get('/api/stripe/einrichten', async (req, res) => {
  const token = process.env.STRIPE_ONBOARDING_TOKEN, konto = process.env.STRIPE_DIREKT_KONTO;
  if (!token || !konto || !stripeDirekt.gleichSicher(String(req.query.t || ''), token)) return res.status(404).send('Nicht gefunden');
  res.setHeader('Cache-Control', 'no-store');
  const seite = (titel, text) => res.send(`<!doctype html><html lang="de"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${titel}</title></head>
<body style="font-family:Arial,sans-serif;max-width:520px;margin:60px auto;padding:0 16px;color:#222">
<h2>${titel}</h2><p style="line-height:1.5">${text}</p></body></html>`);
  try {
    const stripe = getStripe();
    const acc = await stripe.accounts.retrieve(konto);
    if (acc.details_submitted && !(acc.requirements?.currently_due || []).length) {
      // Fertig ist erst, wenn Stripe auch Zahlungen freigibt (charges_enabled)
      return acc.charges_enabled === true
        ? seite('Stripe ist eingerichtet', 'Alle Angaben sind bei Stripe. Ihr Konto ist freigeschaltet. Online-Zahlungen gehen automatisch auf Ihr eigenes Stripe-Konto.')
        : seite('Angaben vollständig', 'Alle Angaben sind bei Stripe und werden geprüft. Sobald Stripe Ihr Konto freischaltet, gehen Online-Zahlungen automatisch auf Ihr eigenes Stripe-Konto.');
    }
    const hier = `https://${req.get('host')}${req.path}?t=${encodeURIComponent(token)}`;
    const link = await stripe.accountLinks.create({
      account: konto, type: 'account_onboarding', refresh_url: hier, return_url: hier,
      collection_options: { fields: 'eventually_due' },
    });
    res.redirect(303, link.url);
  } catch (e) {
    console.error('Stripe-Einrichtung:', e.message);
    res.status(502);
    seite('Gerade nicht erreichbar', 'Stripe antwortet gerade nicht. Bitte öffnen Sie den Link in ein paar Minuten noch einmal.');
  }
});

// ── Restaurant Status (öffentlich) ───────────────────────────────
app.get('/api/status', async (req, res) => {
  try {
    const s = await Settings.findById('restaurant');
    const mode = s ? (s.mode || (s.isOpen ? 'online' : 'geschlossen')) : 'online';
    res.json({ mode, isOpen: mode === 'online' });
  } catch(e) { res.json({ mode: 'online', isOpen: true }); }
});

// ── Restaurant Status (Admin) ─────────────────────────────────────
app.patch('/api/admin/status', auth, async (req, res) => {
  try {
    const { mode, manualOverride } = req.body;
    const update = {};
    if (mode !== undefined)           update.mode           = mode;
    if (manualOverride !== undefined) update.manualOverride = manualOverride;
    // Auto-Modus: sofort berechnen wenn manualOverride auf false gesetzt wird
    if (manualOverride === false && mode === undefined) {
      update.mode = calcAutoMode();
    }
    update.isOpen = (update.mode || mode) === 'online';
    const s = await Settings.findByIdAndUpdate('restaurant', update, { upsert: true, new: true });
    const icons = { online:'✅ ONLINE', geschlossen:'❌ GESCHLOSSEN', neutral:'⚪ NEUTRAL' };
    console.log(`🏪 Restaurant: ${icons[s.mode]} | Manuell: ${s.manualOverride}`);
    res.json({ mode: s.mode, manualOverride: s.manualOverride, isOpen: s.isOpen });
  } catch(e) { res.status(500).json({ message: 'Fehler' }); }
});

// ── Admin: aktuellen Status lesen ────────────────────────────────
app.get('/api/admin/status', auth, async (req, res) => {
  try {
    const s = await Settings.findById('restaurant');
    const mode = s ? (s.mode || (s.isOpen ? 'online' : 'geschlossen')) : 'online';
    res.json({ mode, manualOverride: s ? s.manualOverride : false, isOpen: mode === 'online' });
  } catch(e) { res.status(500).json({ mode: 'online', manualOverride: false }); }
});

app.get('/api/availability', async (req, res) => {
  try {
    const d = await Availability.find({ available: false }).select('itemName -_id');
    res.json({ disabled: d.map(x => x.itemName) });
  } catch(e) { res.status(500).json({ message: 'Fehler' }); }
});

// ── Gutscheincode Verlosung ───────────────────────────────────────
app.post('/api/coupon-raffle', async (req, res) => {
  const { email, name, coupon } = req.body;
  if (!email || !coupon) return res.status(400).json({ error: 'Fehlende Felder' });
  if ((coupon || '').toUpperCase() !== 'ROLLNCONE') return res.status(400).json({ error: 'Ungültiger Gutscheincode' });

  const resend = getResend();
  if (!resend) return res.json({ ok: true });

  const firstName = (name || 'Kunde').split(' ')[0];
  const now = new Date().toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric' });

  const customerHtml = `
<!DOCTYPE html>
<html lang="de">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#fff9f5;font-family:Arial,Helvetica,sans-serif;">
<div style="max-width:580px;margin:0 auto;background:#ffffff;border-radius:16px;overflow:hidden;box-shadow:0 4px 24px rgba(0,0,0,0.08);">

  <!-- Header: Roll N Cone -->
  <div style="background:linear-gradient(135deg,#ff6b35 0%,#ff4b8b 50%,#a855f7 100%);padding:40px 30px;text-align:center;">
    <div style="font-size:52px;margin-bottom:8px;">🍦</div>
    <h1 style="color:#fff;margin:0;font-size:28px;font-weight:900;letter-spacing:-0.5px;">Roll N Cone</h1>
    <p style="color:rgba(255,255,255,0.85);margin:6px 0 0;font-size:14px;letter-spacing:1px;text-transform:uppercase;">× Pizzeria Amoura</p>
  </div>

  <!-- Konfetti Banner -->
  <div style="background:#fff3e0;padding:18px 30px;text-align:center;border-bottom:2px dashed #ffcc80;">
    <p style="margin:0;font-size:22px;font-weight:900;color:#e65100;">🎉 Du bist dabei!</p>
    <p style="margin:4px 0 0;font-size:14px;color:#bf360c;">Deine Teilnahme an der Verlosung wurde erfolgreich registriert.</p>
  </div>

  <!-- Body -->
  <div style="padding:30px 30px 20px;">
    <p style="font-size:16px;color:#333;margin:0 0 16px;">Hallo <strong>${firstName}</strong>,</p>
    <p style="font-size:14px;color:#555;line-height:1.7;margin:0 0 20px;">
      mit dem Gutscheincode <strong style="color:#ff4b8b;font-size:16px;letter-spacing:2px;">ROLLNCONE</strong> hast du erfolgreich an unserer Kooperations-Verlosung zwischen <strong>Pizzeria Amoura</strong> und <strong>Roll N Cone</strong> teilgenommen.
    </p>

    <!-- Gewinn-Box -->
    <div style="background:linear-gradient(135deg,#fff0fb,#fff8f0);border:2px solid #ffd6f0;border-radius:14px;padding:22px;text-align:center;margin-bottom:22px;">
      <p style="margin:0 0 8px;font-size:13px;color:#888;text-transform:uppercase;letter-spacing:1px;">Du kannst gewinnen</p>
      <p style="margin:0;font-size:22px;font-weight:900;color:#a855f7;">🍦 Kostenloses Roll N Cone Erlebnis</p>
      <p style="margin:8px 0 0;font-size:13px;color:#666;">Inkl. deiner Lieblings-Kreation nach Wahl</p>
    </div>

    <div style="background:#f9f9f9;border-radius:10px;padding:16px 20px;margin-bottom:22px;">
      <p style="margin:0 0 8px;font-size:13px;font-weight:700;color:#333;">📋 Deine Teilnahme im Überblick</p>
      <table style="width:100%;font-size:13px;color:#555;border-collapse:collapse;">
        <tr><td style="padding:4px 0;color:#888;">Teilnahmedatum</td><td style="text-align:right;font-weight:600;">${now}</td></tr>
        <tr><td style="padding:4px 0;color:#888;">Code</td><td style="text-align:right;font-weight:600;color:#ff4b8b;">ROLLNCONE</td></tr>
        <tr><td style="padding:4px 0;color:#888;">E-Mail</td><td style="text-align:right;font-weight:600;">${email}</td></tr>
      </table>
    </div>

    <p style="font-size:13px;color:#777;line-height:1.7;margin:0 0 20px;">
      Der Gewinner wird direkt per E-Mail benachrichtigt. Wir wünschen dir viel Glück! 🍀<br>
      Bis dahin – genieße deine Bestellung bei Pizzeria Amoura! 🍕
    </p>
  </div>

  <!-- Roll N Cone Info -->
  <div style="background:linear-gradient(135deg,#ff6b35,#ff4b8b);padding:20px 30px;text-align:center;">
    <p style="color:#fff;margin:0 0 6px;font-size:13px;font-weight:700;text-transform:uppercase;letter-spacing:1px;">Unsere Kooperationspartner</p>
    <p style="color:rgba(255,255,255,0.9);margin:0;font-size:14px;">🍦 Roll N Cone – Frische Eiscreme-Rollen & Waffelkegel</p>
    <a href="https://www.rollncone.de" style="color:#fff;font-size:12px;opacity:0.8;text-decoration:underline;">www.rollncone.de</a>
  </div>

  <!-- Footer -->
  <div style="background:#f7f3ee;padding:14px 30px;text-align:center;">
    <p style="margin:0;font-size:11px;color:#aaa;">Pizzeria Amoura · Oststraße 48 · 59269 Beckum · Tel: 02521 / 829 06 00</p>
    <p style="margin:4px 0 0;font-size:11px;color:#ccc;">Diese E-Mail wurde automatisch generiert.</p>
  </div>
</div>
</body>
</html>`;

  try {
    await resend.emails.send({
      from:    process.env.EMAIL_FROM || 'bestellungen@pizzeria-amoura.de',
      to:      email,
      bcc:     'rachmanfalah5@gmail.com',
      subject: '🎉 Deine Teilnahme an der Roll N Cone Verlosung – Pizzeria Amoura',
      html:    customerHtml
    });
    console.log(`🎟️ Verlosungs-Mail → ${email}`);
    res.json({ ok: true });
  } catch(e) {
    console.error('Coupon-Mail Fehler:', e);
    res.status(500).json({ error: 'E-Mail konnte nicht gesendet werden' });
  }
});

// ── Neue Web-Bestellung (pending) ────────────────────────────────
// ═══════════════════════════════════════════════════════════════
// PREIS-INTEGRITÄT & GRATIS-REGELN (serverseitig, Zwischenlösung)
// Einzelpreise normaler Artikel werden (noch) vom Client übernommen;
// Summen werden serverseitig nachgerechnet und Gratis-Artikel erzwungen.
// ═══════════════════════════════════════════════════════════════
const round2 = n => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const AMOURA_SERVICE_FEE = 0.99;

// Namens-Marker der Gratis-Artikel – müssen mit dem Frontend übereinstimmen
const STAMP_REWARD_NAME = 'Pizza Margherita (groß) 🎁';
const PROMO_FREE_NAME   = 'Pizzabrötchen mit Käse (GRATIS)';

// Mindestbestellwert der Aktion – muss mit addFreePizzaIfNeeded() im Frontend übereinstimmen
const PROMO_MIN_SUBTOTAL = 25;

// Aktion läuft seit 06.10.2026 unbefristet – muss mit isPromotionActive() im Frontend übereinstimmen
function serverPromotionActive() {
  return true;
}

// Zwischensumme (nur bezahlte Artikel) + Gesamt serverseitig nachrechnen
function validateOrderPricing(body) {
  const items = Array.isArray(body.items) ? body.items : [];
  let paidSubtotal = 0;
  for (const i of items) {
    const price = Number(i.price), qty = Number(i.qty);
    if (!Number.isFinite(price) || price < 0) throw new Error('Ungültiger Artikelpreis');
    if (!Number.isFinite(qty)   || qty   < 1) throw new Error('Ungültige Menge');
    paidSubtotal += price * qty;
  }
  paidSubtotal    = round2(paidSubtotal);
  const deliveryFee = Math.max(0, Number(body.deliveryFee) || 0);
  const serviceFee  = AMOURA_SERVICE_FEE;
  const total       = round2(paidSubtotal + deliveryFee + serviceFee);
  return { paidSubtotal, deliveryFee, serviceFee, total };
}

// Gratis-Artikel klassifizieren & Basisregeln prüfen (ohne DB).
// Wirft bei ungültiger Gratis-Gabe; sonst { hasStampReward, hasPromo }.
function classifyFreebies(items, paidSubtotal) {
  const free = (items || []).filter(i => Number(i.price) === 0 && (Number(i.qty) || 1) >= 1);
  let hasStampReward = false, hasPromo = false;
  for (const f of free) {
    if (f.name === STAMP_REWARD_NAME || f.note === 'Gratis-Prämie (Stempelkarte)') hasStampReward = true;
    else if (f.name === PROMO_FREE_NAME) hasPromo = true;
    else throw new Error('Ungültiger Gratis-Artikel');
  }
  // Kein Stapeln: höchstens EINE Gratis-Gabe pro Bestellung
  if (free.length > 1) throw new Error('Nur eine Gratis-Gabe pro Bestellung möglich');
  if (hasPromo && !(serverPromotionActive() && paidSubtotal >= PROMO_MIN_SUBTOTAL)) {
    throw new Error(`Aktion nicht erfüllt (mind. ${PROMO_MIN_SUBTOTAL} € Bestellwert während der Aktion)`);
  }
  return { hasStampReward, hasPromo };
}

// Stempel-Stand eines Kunden ermitteln
async function getStampInfo(userId) {
  const [validOrders, user] = await Promise.all([
    Order.countDocuments({ userId, status: { $nin: ['cancelled', 'awaiting_payment'] } }),
    User.findById(userId).select('stampsRedeemed')
  ]);
  const redeemed     = user?.stampsRedeemed || 0;
  const totalRewards = Math.floor(validOrders / 3);
  return {
    totalOrders:      validOrders,
    stamps:           validOrders % 3,
    rewardsAvailable: Math.max(0, totalRewards - redeemed)
  };
}

// Stempel-Prämie einer Online-Bestellung genau EINMAL verbuchen (bei Zahlungseingang).
// Atomarer Guard verhindert Doppel-Verbuchung (Webhook + verify-payment).
async function consumeStampRewardOnce(order) {
  if (!order || !order.userId || !order.stampRewardPending) return;
  const won = await Order.findOneAndUpdate(
    { _id: order._id, stampRewardPending: true, stampRewardConsumed: { $ne: true } },
    { $set: { stampRewardConsumed: true } }
  );
  if (!won) return; // ein anderer Aufruf hat bereits verbucht
  // Nur verbuchen, wenn der Kunde tatsächlich (noch) eine Prämie offen hat
  const info = await getStampInfo(order.userId);
  if (info.rewardsAvailable > 0) {
    await User.findByIdAndUpdate(order.userId, { $inc: { stampsRedeemed: 1 } });
  }
}

// Nur Barzahlung von der Bestellseite. Den früheren POS-Weg (source 'pos':
// sofort bestätigt, Betrag aus dem Request, Mails und Druck) gibt es nicht
// mehr – siehe bestellung.js.
app.post('/api/orders', async (req, res) => {
  try {
    const auswahl = webBestellungAusRequest(req.body);
    if (auswahl.fehler) return res.status(400).json({ message: auswahl.fehler });

    // userId aus Kunden-JWT extrahieren falls vorhanden (Gastbestellung bleibt möglich)
    let userId = null;
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      try {
        const decoded = jwt.verify(authHeader.split(' ')[1], process.env.JWT_SECRET);
        userId = decoded.id;
      } catch {} // Gastbestellung – kein Fehler
    }

    // Webbestellungen serverseitig absichern
    let pricing, free;
    try {
      pricing = validateOrderPricing(req.body);
      free    = classifyFreebies(req.body.items, pricing.paidSubtotal);
    } catch (e) { return res.status(400).json({ message: e.message }); }

    // Stempel-Prämie: nur eingeloggt & berechtigt – und hier verbuchen
    if (free.hasStampReward) {
      if (!userId) return res.status(401).json({ message: 'Für die Gratis-Prämie bitte einloggen' });
      const info = await getStampInfo(userId);
      if (info.rewardsAvailable <= 0) return res.status(400).json({ message: 'Keine Gratis-Prämie verfügbar' });
      await User.findByIdAndUpdate(userId, { $inc: { stampsRedeemed: 1 } });
    }

    const orderNum = await getNextOrderNum();
    // Stripe-Konto, Stripe-Gebuehr, Status usw. setzt nur der Server, nie der
    // Aufrufer (siehe bestellung.js).
    const order    = new Order({
      ...auswahl.felder, orderNum, userId,
      subtotal: pricing.paidSubtotal, deliveryFee: pricing.deliveryFee,
      serviceFee: pricing.serviceFee, total: pricing.total,
    });
    await order.save();
    await sendCouponRaffleEmail(order);

    // Stempel-Stand für eingeloggte Kunden mitliefern (für Hinweis im Danke-Fenster)
    let stamp = null;
    if (userId) { try { stamp = await getStampInfo(userId); } catch {} }
    res.status(201).json({ orderNum: order.orderNum, statusToken: order.statusToken, order, stamp });
  } catch(e) { console.error(e); res.status(500).json({ message: 'Fehler beim Speichern' }); }
});

// ── Bestellstatus fuer den wartenden Kunden (oeffentlich, Token-geschuetzt) ──
// Der Kunde wartet nach dem Absenden auf die Annahme durch das Restaurant.
// Antwortet absichtlich minimal: kein Name, keine Adresse, keine Betraege.
app.get('/api/orders/status/:token', async (req, res) => {
  try {
    const o = await Order.findOne({ statusToken: req.params.token })
      .select('status paymentStatus prepTime orderNum mode cancelReason');
    // Der Marker unterscheidet diese 404 von der eines Backends, das die Route
    // noch gar nicht kennt -- etwa im Fenster zwischen Seiten- und Backend-Deploy.
    if (!o) return res.status(404).json({ message: 'Nicht gefunden', unbekannterSchluessel: true });
    res.json({
      status:           o.status,
      paymentStatus:    o.paymentStatus,
      estimatedMinutes: o.prepTime || null,
      orderNum:         o.orderNum,
      mode:             o.mode,
      cancelReason:     o.cancelReason || ''
    });
  } catch (e) {
    console.error('Statusabfrage:', e.message);
    res.status(500).json({ message: 'Fehler' });
  }
});

// ── Stripe Direct Charges: Hilfen ─────────────────────────────────
// "Bereit" heisst charges_enabled. Das Ergebnis haelt 5 Minuten, damit nicht jede
// Bestellung einen Zusatzaufruf macht. Fehler oder Zeitlimit heissen "nicht bereit".
const direktKontoBereit = stripeDirekt.erstelleKontoPruefer({
  abrufen: async konto => (await getStripe().accounts.retrieve(konto)).charges_enabled === true,
  melden:  e => console.warn('Stripe-Direktkonto nicht abfragbar, alter Weg:', e.message),
});

// acct_... wenn dieser Checkout als Direct Charge laufen soll, sonst null (alter Weg).
function direktKontoFuerCheckout() {
  return stripeDirekt.direktKontoWaehlen({
    konto: process.env.STRIPE_DIREKT_KONTO, ab: process.env.STRIPE_DIREKT_AB,
    jetzt: new Date(), istBereit: direktKontoBereit,
  });
}

// Einmal beim Start sagen, was eingestellt ist (nur wenn ueberhaupt ein Direktkonto gesetzt ist)
if (process.env.STRIPE_DIREKT_KONTO) {
  const ab = process.env.STRIPE_DIREKT_AB;
  if (stripeDirekt.stichtagAusText(ab) === null) {
    console.error(`⚠️  STRIPE_DIREKT_AB "${ab}" ist kein Datum JJJJ-MM-TT: Online-Zahlungen bleiben auf dem alten Weg`);
  } else {
    console.log(`💳 Stripe Direct Charges: Konto …${process.env.STRIPE_DIREKT_KONTO.slice(-4)}${ab ? ' ab ' + ab : ''}, sobald Stripe es freigibt`);
  }
  if (!process.env.STRIPE_CONNECT_WEBHOOK_SECRET) {
    console.warn('⚠️  STRIPE_CONNECT_WEBHOOK_SECRET fehlt: Zahlungen auf dem Direktkonto kommen nur ueber verify-payment und Wachhund an');
  }
}

// Checkout-Sitzung einer Bestellung abrufen. Direct-Sitzungen liegen auf dem Konto
// des Ladens; alte Bestellungen werden genau wie bisher ohne Option abgefragt.
function sitzungAbrufen(stripe, sessionId, konto) {
  return konto
    ? stripe.checkout.sessions.retrieve(sessionId, {}, { stripeAccount: konto })
    : stripe.checkout.sessions.retrieve(sessionId);
}

// Echte Stripe-Gebuehr einer bezahlten Direct-Bestellung nachlesen und speichern.
// Bewusst ohne await aufrufen: Die Zahlungsbestaetigung wartet nie darauf und kann
// daran nicht scheitern. Wirft nie; Fehler nur mit Bestellnummer ins Log.
async function stripeGebuehrNachlesen(order) {
  try {
    if (!order || !order.stripeAccount || !order.stripePaymentIntentId) return;
    if (Number.isInteger(order.stripeGebuehrCent)) return;
    const pi = await getStripe().paymentIntents.retrieve(order.stripePaymentIntentId,
      { expand: ['latest_charge.balance_transaction'] }, { stripeAccount: order.stripeAccount });
    const cent = stripeDirekt.gebuehrCentAusPaymentIntent(pi);
    if (cent === null) return;   // Stripe kennt sie noch nicht, der Nachhol-Lauf versucht es spaeter
    await Order.updateOne({ _id: order._id, stripeGebuehrCent: { $exists: false } }, { $set: { stripeGebuehrCent: cent } });
  } catch (e) {
    console.warn(`Stripe-Gebuehr #${order?.orderNum} nicht gelesen: ${e.message}`);
  }
}

// ── Stripe Checkout ───────────────────────────────────────────────
app.post('/api/create-stripe-checkout', async (req, res) => {
  try {
    const { items, customer, mode, note } = req.body;

    // Zugriffsschluessel schon hier erzeugen: die Rueckkehr-URL wird gebaut,
    // bevor die Bestellung existiert, und muss ihn mitfuehren.
    const statusToken = crypto.randomBytes(9).toString('base64url');


    // userId aus Kunden-JWT (falls eingeloggt) – für Kontoverknüpfung & Stempel
    let userId = null;
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      try { userId = jwt.verify(authHeader.split(' ')[1], process.env.JWT_SECRET).id; } catch {}
    }

    // Preis-Integrität + Gratis-Regeln serverseitig
    let pricing, free;
    try {
      pricing = validateOrderPricing(req.body);
      free    = classifyFreebies(items, pricing.paidSubtotal);
    } catch (e) { return res.status(400).json({ message: e.message }); }

    // Stempel-Prämie: nur eingeloggt & berechtigt – hier verbuchen
    if (free.hasStampReward) {
      if (!userId) return res.status(401).json({ message: 'Für die Gratis-Prämie bitte einloggen' });
      const info = await getStampInfo(userId);
      if (info.rewardsAvailable <= 0) return res.status(400).json({ message: 'Keine Gratis-Prämie verfügbar' });
      // Verbuchung erst bei Zahlungseingang (siehe consumeStampRewardOnce)
    }

    const { paidSubtotal: subtotal, deliveryFee, serviceFee, total } = pricing;
    const orderNum = await getNextOrderNum();

    const lineItems = items.filter(i => i.price > 0).map(i => ({
      price_data: { currency:'eur',
        product_data: { name: `${i.qty}× ${i.name}${i.note?' ('+i.note+')':''}` },
        unit_amount: Math.round(i.price * 100) },
      quantity: i.qty,
    }));
    if (deliveryFee > 0) lineItems.push({
      price_data: { currency:'eur', product_data:{ name:'Liefergebühr' }, unit_amount: Math.round(deliveryFee*100) }, quantity:1
    });
    if (serviceFee > 0) lineItems.push({
      price_data: { currency:'eur', product_data:{ name:'Servicegebühr' }, unit_amount: Math.round(serviceFee*100) }, quantity:1
    });

    // Stripe Connect: Provision berechnen
    // serviceFee(0,99€) + Stripe-Transaktionsgebühr (1,5% + 0,25€)
    // stripeFee in appFee einrechnen → Gastro trägt Stripe-Gebühren, FlueVate behält vollen Anteil
    const stripeFee = Math.round((total * 0.015 + 0.25) * 100);
    const appFee = Math.round(serviceFee * 100) + stripeFee;

    const sessionOpts = {
      line_items: lineItems,
      mode: 'payment',
      ...(customer.email ? { customer_email: customer.email } : {}),
      locale: 'de',
      metadata: { orderNum: String(orderNum) },
      success_url: `https://pizzeria-amoura.de?order=${orderNum}&t=${statusToken}&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url:  `https://pizzeria-amoura.de?payment=cancelled`,
    };

    // Direct Charge auf dem eigenen Konto des Ladens: keine application_fee, kein
    // transfer_data. Der Gast zahlt denselben Betrag inkl. Servicegebuehr; FlueVate
    // rechnet die Servicegebuehr per Rechnung und SEPA-Lastschrift ab.
    // Zahlungsarten wie im Connect-Zweig (nur Karte), bewusst nicht erweitert.
    let session = null, direktKonto = await direktKontoFuerCheckout();
    if (direktKonto) {
      try {
        session = await getStripe().checkout.sessions.create(
          { ...sessionOpts, payment_method_types: ['card'] }, { stripeAccount: direktKonto });
      } catch (e) {
        // Nie ein Fehler fuer den Gast: dann eben der alte Weg, und das Konto gilt kurz als nicht bereit
        console.error('Direct-Checkout fehlgeschlagen, alter Weg:', e.message);
        direktKontoBereit.alsNichtBereitMerken(direktKonto);
        direktKonto = null;
      }
    }

    // Alter Weg (Destination Charge), unveraendert
    if (!session) {
      // Stripe Connect wenn konfiguriert
      if (process.env.STRIPE_CONNECT_ACCOUNT) {
        // Mit Connect: payment_method_types explizit (Klarna nicht mit Connect kompatibel)
        sessionOpts.payment_method_types = ['card'];
        sessionOpts.payment_intent_data = {
          application_fee_amount: appFee,
          transfer_data: { destination: process.env.STRIPE_CONNECT_ACCOUNT }
        };
      } else {
        // Ohne Connect: alle im Stripe-Dashboard aktivierten Methoden erlauben
        // (Karte, Apple Pay, Google Pay, Klarna, etc.)
        sessionOpts.automatic_payment_methods = { enabled: true };
      }

      session = await getStripe().checkout.sessions.create(sessionOpts);
    }

    const order = new Order({
      items, subtotal, deliveryFee, serviceFee, total,
      customer, mode, note, orderNum, userId,
      coupon: req.body.coupon || null,
      payment: 'stripe', paymentStatus: 'pending',
      stripeSessionId: session.id, status: 'awaiting_payment', statusToken,
      ...(direktKonto ? { stripeAccount: direktKonto } : {}),
      stampRewardPending: !!free.hasStampReward
    });
    await order.save();
    res.json({ url: session.url, orderNum });
  } catch(e) { console.error(e); res.status(500).json({ message: 'Stripe Fehler: '+e.message }); }
});

// ── Stripe Webhook ────────────────────────────────────────────────
app.post('/api/stripe-webhook', async (req, res) => {
  let event;
  try {
    // Erst das Geheimnis des Plattform-Endpunkts, dann (falls gesetzt) das des
    // Connect-Endpunkts, ueber den die Ereignisse des Direktkontos kommen.
    event = stripeDirekt.webhookEreignisPruefen(
      geheimnis => getStripe().webhooks.constructEvent(req.body, req.headers['stripe-signature'], geheimnis),
      [process.env.STRIPE_WEBHOOK_SECRET, process.env.STRIPE_CONNECT_WEBHOOK_SECRET]);
  } catch(e) { return res.status(400).send('Webhook Error: '+e.message); }

  // Der Connect-Endpunkt bekommt die Ereignisse ALLER Laeden der Plattform. Ereignisse
  // fremder Konten quittieren und liegen lassen, sonst wiederholt Stripe sie tagelang.
  if (!stripeDirekt.ereignisFuerUns(event, process.env.STRIPE_DIREKT_KONTO)) {
    return res.json({ received: true });
  }

  // Nur aus `awaiting_payment` heraus, und atomar. Stripe wiederholt eine
  // Zustellung bis zu drei Tage lang. Bis dahin ist die Bestellung laengst per
  // verify-payment oder Wachhund eingebucht, vielleicht schon ausgeliefert.
  // Ohne die Statusbedingung setzt eine spaete Wiederholung sie auf `pending`
  // zurueck, und sie steht als neue Bestellung an der Kasse. Genau das drohte
  // am 18.09.2026, als die Webhooks nach fuenf Tagen Ausfall wieder durchkamen.
  try {
    if (event.type === 'checkout.session.completed') {
      const s = event.data.object;
      const order = await Order.findOneAndUpdate(
        { stripeSessionId: s.id, status: 'awaiting_payment' },
        { $set: { paymentStatus: 'paid', status: 'pending', stripePaymentIntentId: s.payment_intent } }, // wartet auf Admin-Bestätigung
        { new: true });
      if (order) {
        console.log(`💳 Bezahlt: #${order.orderNum} → wartet auf Bestätigung`);
        stripeGebuehrNachlesen(order);   // ohne await, nur Direct-Bestellungen
        await sendCouponRaffleEmail(order);
        await consumeStampRewardOnce(order);
      }
    }
    if (event.type === 'checkout.session.expired') {
      await Order.findOneAndUpdate({ stripeSessionId: event.data.object.id, status: 'awaiting_payment' }, { status:'cancelled' });
    }
  } catch(e) {
    // Antworten statt haengen lassen: Stripe versucht es spaeter erneut, und
    // dank der Statusbedingung richtet die Wiederholung keinen Schaden an.
    console.error('Stripe-Webhook Verarbeitung fehlgeschlagen:', e.message);
    return res.status(500).send('Verarbeitung fehlgeschlagen');
  }
  res.json({ received: true });
});

// ── Zahlungsverifikation (Fallback falls Webhook fehlschlägt) ──
app.post('/api/verify-payment', async (req, res) => {
  try {
    const { sessionId } = req.body;
    if (!sessionId) return res.status(400).json({ ok: false, message: 'sessionId fehlt' });

    // Direct-Sitzungen liegen auf dem Konto des Ladens: das Konto steht an der Bestellung
    const vorab   = await Order.findOne({ stripeSessionId: sessionId }).select('stripeAccount');
    const session = await sitzungAbrufen(getStripe(), sessionId, vorab?.stripeAccount);
    if (session.payment_status !== 'paid') {
      return res.json({ ok: false, message: 'Noch nicht bezahlt' });
    }

    const order = await Order.findOne({ stripeSessionId: sessionId });
    if (!order) return res.status(404).json({ ok: false, message: 'Bestellung nicht gefunden' });

    if (order.status === 'awaiting_payment') {
      order.paymentStatus = 'paid';
      order.status = 'pending';
      order.stripePaymentIntentId = session.payment_intent;
      await order.save();
      console.log(`✅ Zahlung verifiziert (Fallback): #${order.orderNum}`);
      stripeGebuehrNachlesen(order);   // ohne await, nur Direct-Bestellungen
      await sendCouponRaffleEmail(order);
      await consumeStampRewardOnce(order);
    }

    res.json({ ok: true, orderNum: order.orderNum });
  } catch(e) {
    console.error('verify-payment Fehler:', e.message);
    res.status(500).json({ ok: false, message: e.message });
  }
});

// ── PayPal Checkout ───────────────────────────────────────────────
// Prueft und rechnet alles, was create-stripe-checkout dieses Standorts prueft und
// rechnet, Zeile fuer Zeile:
//  - Kunden-JWT (userId) wie bei Stripe
//  - Preis-Integritaet: validateOrderPricing (Zwischensumme aus den Positionen,
//    Liefergebuehr >= 0, feste Servicegebuehr 0,99 €, Gesamtbetrag vom Server)
//  - Gratis-Regeln: classifyFreebies (hoechstens eine Gratis-Gabe, Aktion nur ab 25 €,
//    unbekannte 0-€-Artikel abgelehnt), Stempel-Praemie nur eingeloggt und berechtigt,
//    verbucht erst bei Zahlungseingang (consumeStampRewardOnce)
//  - Felder einzeln uebernommen wie bei Stripe (items, customer, mode, note, coupon);
//    Status, Zahlungsstand, Betraege setzt nur der Server
// Liefergebiet/Mindestbestellwert und Oeffnungszeit prueft auch die Stripe-Route hier
// nicht serverseitig (nur die Seite) - bewusst gleich gehalten. Zusaetzlich zu Stripe:
//  - PayPal bereit (sonst 503 mit paypal:false, die Seite nimmt PayPal dann heraus)
//  - customer muss ein Objekt sein (Stripe scheitert sonst mit 500 an customer.email)
//  - betragPruefen (nicht leer, ganze Mengen, Betrag > 0) und die Bestellung ist gueltig,
//    BEVOR PayPal gefragt wird (Schema: mode, Pflichtfelder)
// Eingezogen wird der gespeicherte Gesamtbetrag (EUR, 2 Stellen).
const PAYPAL_AUS = 'PayPal ist derzeit nicht möglich. Bitte wähle eine andere Zahlungsart.';
const LADEN_NAME = 'Pizzeria Amoura';

app.post('/api/create-paypal-order', async (req, res) => {
  try {
    if (!(await paypalBereit())) return res.status(503).json({ message: PAYPAL_AUS, paypal: false });
    const { items, customer, mode, note } = req.body || {};
    // create-stripe-checkout liest customer.email und scheitert ohne customer
    if (!customer || typeof customer !== 'object' || Array.isArray(customer)) {
      return res.status(400).json({ message: 'Bitte gib deine Kontaktdaten an.' });
    }

    // Zugriffsschluessel schon hier erzeugen: die Rueckkehr-URL wird gebaut,
    // bevor die Bestellung existiert, und muss ihn mitfuehren.
    const statusToken = crypto.randomBytes(9).toString('base64url');

    // userId aus Kunden-JWT (falls eingeloggt) – für Kontoverknüpfung & Stempel
    let userId = null;
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      try { userId = jwt.verify(authHeader.split(' ')[1], process.env.JWT_SECRET).id; } catch {}
    }

    // Preis-Integrität + Gratis-Regeln serverseitig (wie create-stripe-checkout)
    let pricing, free;
    try {
      pricing = validateOrderPricing(req.body);
      free    = classifyFreebies(items, pricing.paidSubtotal);
    } catch (e) { return res.status(400).json({ message: e.message }); }

    // Stempel-Prämie: nur eingeloggt & berechtigt
    if (free.hasStampReward) {
      if (!userId) return res.status(401).json({ message: 'Für die Gratis-Prämie bitte einloggen' });
      const info = await getStampInfo(userId);
      if (info.rewardsAvailable <= 0) return res.status(400).json({ message: 'Keine Gratis-Prämie verfügbar' });
      // Verbuchung erst bei Zahlungseingang (siehe consumeStampRewardOnce)
    }

    const { paidSubtotal: subtotal, deliveryFee, serviceFee, total } = pricing;
    const betragFehler = PaypalDirekt.betragPruefen({ items, subtotal, total });
    if (betragFehler) return res.status(400).json({ message: betragFehler });

    const order = new Order({
      items, subtotal, deliveryFee, serviceFee, total,
      customer, mode, note, userId,
      coupon: req.body.coupon || null,
      payment: 'paypal', paymentStatus: 'pending',
      status: 'awaiting_payment', statusToken,
      stampRewardPending: !!free.hasStampReward
    });
    // Erst pruefen, dann PayPal fragen: eine ungueltige Bestellung soll nie eine
    // PayPal-Zahlung ohne Gegenstueck in der Datenbank hinterlassen.
    if (order.validateSync()) {
      return res.status(400).json({ message: 'Die Bestellung ist unvollständig. Bitte lade die Seite neu und versuche es erneut.' });
    }
    const orderNum = await getNextOrderNum();
    order.orderNum = orderNum;

    let ppOrder, url;
    try {
      ppOrder = await paypalClient().bestellungAnlegen(
        PaypalDirekt.bestellungFuerPaypal({ orderNum, total, statusToken, frontend: PAYPAL_FRONTEND, laden: LADEN_NAME }),
        `amoura-${orderNum}-${statusToken}`);
      url = PaypalDirekt.freigabeLink(ppOrder);
      if (!PaypalDirekt.istPaypalId(ppOrder.id) || !url) throw new Error('Antwort ohne Bestellnummer oder Freigabe-Link');
    } catch (e) {
      // Sofort neu pruefen. Nur wenn PayPal wirklich nicht (mehr) geht, verschwindet
      // PayPal von der Seite; sonst darf der Gast es erneut versuchen.
      console.error('PayPal-Bestellung konnte nicht angelegt werden:', e.message);
      paypalPruefer.vergessen();
      const nochBereit = await paypalBereit();
      return res.status(503).json({
        message: nochBereit
          ? 'Die PayPal-Zahlung konnte nicht gestartet werden. Bitte versuche es erneut oder wähle eine andere Zahlungsart.'
          : PAYPAL_AUS,
        paypal: nochBereit,
      });
    }

    order.paypalOrderId = ppOrder.id;
    await order.save();
    res.json({ url, orderNum });
  } catch(e) { console.error(e); res.status(500).json({ message: 'Die PayPal-Zahlung konnte nicht gestartet werden. Bitte versuche es erneut.' }); }
});

// Was nach dem Zahlungseingang einer PayPal-Bestellung passiert, genau wie bei Stripe
// (Webhook, verify-payment): Verlosungs-Mail und Stempel-Praemie verbuchen (atomar,
// genau einmal). Fehler hier duerfen die Einbuchung nie zuruecknehmen.
async function nachPaypalZahlung(order) {
  try { await sendCouponRaffleEmail(order); } catch (e) { console.error('PayPal: Verlosungs-Mail:', e.message); }
  try { await consumeStampRewardOnce(order); } catch (e) { console.error(`PayPal: Stempel #${order.orderNum}:`, e.message); }
}

// Datenbank-Seite des PayPal-Abgleichs (paypal-direkt.js). Beides atomar:
//  einbuchen    - nur aus awaiting_payment; oder, wenn der Wachhund die Bestellung
//                 gerade als nie bezahlt abgeschlossen hat, waehrend ein Einzug noch
//                 lief (dann ist das Geld da und die Bestellung muss an die Kasse).
//  abschliessen - nie bezahlt: cancelled wie eine abgelaufene Stripe-Zahlung (kein
//                 Storno, keine Mail, paymentStatus bleibt pending -> weder Kasse
//                 noch Umsatz noch Stornoliste, FUER_KASSE_PAYPAL).
function paypalSpeicher({ nachgeholt = false } = {}) {
  return {
    async einbuchen(order, einzug) {
      const setzen = { paymentStatus: 'paid', status: 'pending', paypalCaptureId: einzug.id, ...(nachgeholt ? { nachgeholt: true } : {}) };
      const basis = { _id: order._id, payment: 'paypal', paypalOrderId: order.paypalOrderId };
      const gebucht = await Order.findOneAndUpdate({ ...basis, status: 'awaiting_payment' },
        { $set: setzen }, { new: true });
      if (gebucht) {
        console.log(`✅ PayPal-Zahlung eingebucht: #${gebucht.orderNum}`);
        await nachPaypalZahlung(gebucht);
        return gebucht;
      }
      const zurueck = await Order.findOneAndUpdate(
        { ...basis, status: 'cancelled', zahlungAbgelaufen: true, paymentStatus: 'pending' },
        { $set: { ...setzen, nachgeholt: true }, $unset: { zahlungAbgelaufen: 1 } }, { new: true });
      if (zurueck) {
        console.error(`🚨 PayPal: #${zurueck.orderNum} war als nie bezahlt abgeschlossen, Einzug kam doch durch - jetzt auf pending`);
        await nachPaypalZahlung(zurueck);
        wachhundMelden([zurueck], { anbieter: 'PayPal' }).catch(e => console.error('Wachhund-Mail:', e.message));
      }
      return zurueck;
    },
    async abschliessen(order) {
      const r = await Order.findOneAndUpdate({ _id: order._id, payment: 'paypal', status: 'awaiting_payment' },
        { $set: { status: 'cancelled', zahlungAbgelaufen: true } }, { new: true });
      return !!r;
    },
  };
}
const paypalBestellungFinden = id => Order.findOne({ paypalOrderId: String(id), payment: 'paypal' });

// ── PayPal Capture (nach Rückkehr / Fallback) ─────────────────────
// Zieht nur ein, solange die Bestellung auf awaiting_payment steht, und bucht nur ein,
// wenn Betrag und Waehrung passen (paypal-direkt.js: rueckkehrVerarbeiten).
app.post('/api/paypal-capture', async (req, res) => {
  try {
    const r = await PaypalDirekt.rueckkehrVerarbeiten({
      body: req.body, env: process.env, finden: paypalBestellungFinden,
      client: paypalClient(), speicher: paypalSpeicher() });
    res.status(r.status).json(r.json);
  } catch(e) {
    console.error('paypal-capture Fehler:', e.message);
    res.status(500).json({ ok: false, message: 'Die Zahlung konnte gerade nicht bestätigt werden.' });
  }
});

// ── PayPal Webhook (Signatur per Verify-API → nutzt geparstes JSON) ─
// Den Webhook (CHECKOUT.ORDER.APPROVED, PAYMENT.CAPTURE.COMPLETED) legt der Server selbst
// in der PayPal-App an (paypalWebhook). Ohne bekannten Webhook oder ohne gueltige
// Signatur wird nichts eingebucht. Scheitert die Signaturpruefung, sieht der Server
// (hoechstens alle 10 Minuten) nach, ob es den gemerkten Webhook noch gibt.
app.post('/api/paypal-webhook', async (req, res) => {
  try {
    paypalWebhook.anstossen();   // noch keiner bekannt: im Hintergrund sicherstellen
    const r = await PaypalDirekt.webhookVerarbeiten({
      env: process.env, webhookId: paypalWebhook.id(), beiSignaturFehler: paypalWebhook.verdachtMelden,
      headers: req.headers, event: req.body,
      client: paypalClient(), finden: paypalBestellungFinden, speicher: paypalSpeicher() });
    res.status(r.status).json(r.json);
  } catch(e) {
    console.error('paypal-webhook Fehler:', e.message);
    res.status(500).json({ message: 'error' });
  }
});

// ── PayPal-Zustand fuer den Betreiber (Admin) ────────────────────
// GET /api/admin/paypal  (gleiche Anmeldung wie die anderen Admin-Routen)
// Klartext ohne Geheimnisse: Schluessel gesetzt ja/nein, Modus live/aus, Probe-Anmeldung,
// Webhook vorhanden samt Adresse, fuer Gaeste sichtbar ja/nein, naechster Schritt.
// Stoesst das Sicherstellen des Webhooks an (wartet hoechstens 10 s); ?erneut=1 uebergeht
// die Pause nach einem Fehlschlag und sieht in der PayPal-App nach (hoechstens alle 30 s).
app.get('/api/admin/paypal', auth, async (req, res) => {
  try {
    const pk = PaypalDirekt.paypalKonfiguration(process.env);
    let timer;
    await Promise.race([
      req.query.erneut === '1' ? paypalWebhook.sicherstellen({ erzwingen: true }) : paypalWebhook.anstossen(),
      new Promise(r => { timer = setTimeout(r, 10000); }),
    ]).finally(() => clearTimeout(timer));
    if (pk.zugang) await paypalPruefer(pk.clientId);   // zwischengespeichert, hoechstens 4 s
    const sichtbar = await paypalBereit();
    res.set('Cache-Control', 'no-store');
    res.json(PaypalDirekt.paypalStatus({ env: process.env, probe: pk.zugang ? paypalProbe : null,
      webhook: paypalWebhook.zustand(), sichtbar }));
  } catch (e) {
    console.error('PayPal-Status:', e.message);
    res.status(500).json({ message: 'PayPal-Zustand nicht lesbar' });
  }
});

// ── Stripe-Bestellungen nachträglich einbuchen (Admin) ──────────
app.post('/api/admin/recover-stripe-orders', auth, async (_req, res) => {
  try {
    const stuck = await Order.find({ status: 'awaiting_payment', payment: 'stripe' });
    const recovered = [];
    for (const order of stuck) {
      try {
        const session = await sitzungAbrufen(getStripe(), order.stripeSessionId, order.stripeAccount);
        if (session.payment_status === 'paid') {
          order.paymentStatus = 'paid';
          order.status = 'pending';
          order.stripePaymentIntentId = session.payment_intent;
          await order.save();
          recovered.push(order.orderNum);
          console.log(`🔁 Nachträglich eingebucht: #${order.orderNum}`);
          stripeGebuehrNachlesen(order);   // ohne await, nur Direct-Bestellungen
          await consumeStampRewardOnce(order);
        }
      } catch(e) {
        console.warn(`Stripe-Abfrage für #${order.orderNum} fehlgeschlagen:`, e.message);
      }
    }
    res.json({ recovered, total: stuck.length });
  } catch(e) {
    res.status(500).json({ message: e.message });
  }
});

// ═══════════════════════════════════════════════════════════════
// ADMIN ROUTES
// ═══════════════════════════════════════════════════════════════

app.get('/api/admin/customers/:userId/orders', auth, async (req, res) => {
  try {
    const orders = await Order.find({ ...FUER_KASSE_PAYPAL, userId: req.params.userId })
      .sort({ createdAt: -1 })
      .limit(50);
    res.json(orders);
  } catch(e) {
    res.status(500).json({ message: 'Fehler beim Laden der Bestellungen' });
  }
});

app.get('/api/admin/customers', auth, async (req, res) => {
  try {
    const users = await User.find().select('-password').sort({ createdAt: -1 });
    const userIds = users.map(u => u._id);
    const [stats, stampStats] = await Promise.all([
      Order.aggregate([
        { $match: { ...FUER_KASSE_PAYPAL, userId: { $in: userIds } } },
        { $group: { _id: '$userId', count: { $sum: 1 }, total: { $sum: '$total' }, lastOrder: { $max: '$createdAt' } } }
      ]),
      Order.aggregate([
        { $match: { ...FUER_KASSE_PAYPAL, userId: { $in: userIds }, status: { $nin: ['cancelled', 'awaiting_payment'] } } },
        { $group: { _id: '$userId', validOrders: { $sum: 1 } } }
      ])
    ]);
    const statsMap = {};
    stats.forEach(s => { statsMap[s._id.toString()] = s; });
    const stampMap = {};
    stampStats.forEach(s => { stampMap[s._id.toString()] = s.validOrders; });
    const result = users.map(u => {
      const validOrders   = stampMap[u._id.toString()] || 0;
      const redeemed      = u.stampsRedeemed || 0;
      const totalRewards  = Math.floor(validOrders / 3);
      const rewardsAvail  = Math.max(0, totalRewards - redeemed);
      const currentStamps = validOrders % 3;
      return {
        ...u.toObject(),
        orderCount:      statsMap[u._id.toString()]?.count || 0,
        orderTotal:      statsMap[u._id.toString()]?.total || 0,
        lastOrder:       statsMap[u._id.toString()]?.lastOrder || null,
        stamps:          currentStamps,
        rewardsAvailable: rewardsAvail,
      };
    });
    res.json(result);
  } catch(e) {
    res.status(500).json({ message: 'Fehler beim Laden der Kunden' });
  }
});

// Einfacher In-Memory-Brute-Force-Schutz (ohne Extra-Dependency): max. 10 Versuche / 15 Min / IP
const loginAttempts = new Map();
function loginRateLimit(req, res, next) {
  const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.ip || 'unknown';
  const now = Date.now(), WIN = 15 * 60 * 1000;
  const rec = loginAttempts.get(ip);
  if (rec && now - rec.first < WIN && rec.count >= 10) {
    return res.status(429).json({ message: 'Zu viele Versuche. Bitte in 15 Minuten erneut versuchen.' });
  }
  if (!rec || now - rec.first >= WIN) loginAttempts.set(ip, { count: 1, first: now });
  else rec.count++;
  req._loginIp = ip;
  next();
}

app.post('/api/admin/login', loginRateLimit, (req, res) => {
  if (req.body.password === process.env.ADMIN_PASSWORD) {
    loginAttempts.delete(req._loginIp); // erfolgreicher Login → Zähler zurücksetzen
    const token = jwt.sign({ role: 'admin' }, process.env.JWT_SECRET, { expiresIn: '12h' });
    return res.json({ token });
  }
  res.status(401).json({ message: 'Falsches Passwort' });
});

// Kassen-App druckt bei Artikeln mit Extras nur die Extras -- die Anmerkung
// am Artikel geht deshalb als Extra mit (kasse.js).
app.use('/api/admin/orders', kasseAnmerkung());

// ── Pending Bestellungen (für 5s Polling) ───────────────────────
app.get('/api/admin/orders/pending', auth, async (req, res) => {
  try { res.json({ pending: await Order.find({ ...FUER_KASSE_PAYPAL, status:'pending' }).sort({ createdAt:1 }) }); }
  catch(e) { res.status(500).json({ message:'Fehler' }); }
});

// ── Alle Bestellungen ────────────────────────────────────────────
app.get('/api/admin/orders', auth, async (req, res) => {
  try {
    const dateParam = req.query.date; // z.B. "2026-04-25"

    if (dateParam) {
      // ── Vergangenheits-Abfrage: nur Bestellungen dieses Tages ──
      // Deutschland = UTC+2 (CEST) / UTC+1 (CET)
      // Server läuft in UTC → 2h abziehen damit der volle deutsche Tag abgedeckt ist
      const from = new Date(dateParam + 'T00:00:00+02:00');
      const to   = new Date(dateParam + 'T23:59:59+02:00');
      const orders = await Order.find({
        ...FUER_KASSE_PAYPAL,
        status:    { $nin: ['pending', 'awaiting_payment'] },
        createdAt: { $gte: from, $lte: to }
      }).sort({ createdAt: -1 });
      const valid = orders.filter(o => o.status !== 'cancelled');
      return res.json({
        orders,
        stats: {
          todayCount:   orders.length,
          todayRevenue: valid.reduce((s,o) => s+(o.total||0), 0),
          active:       orders.filter(o=>['confirmed','preparing'].includes(o.status)).length,
          done:         orders.filter(o=>['ready','delivered'].includes(o.status)).length,
          cancelled:    orders.filter(o=>o.status==='cancelled').length,
          unpaid:       orders.filter(o=>o.paymentStatus!=='paid'&&o.status!=='cancelled').length,
        }
      });
    }

    const monthParam = req.query.month; // z.B. "2026-06"
    if (monthParam) {
      // ── Monats-Abfrage: alle Bestellungen des Monats (für Monatsabschluss-Druck) ──
      const [y, m] = monthParam.split('-').map(Number);
      const ny = m === 12 ? y + 1 : y;
      const nm = m === 12 ? 1 : m + 1;
      const from = new Date(`${monthParam}-01T00:00:00+02:00`);
      const to   = new Date(`${ny}-${String(nm).padStart(2,'0')}-01T00:00:00+02:00`);
      const orders = await Order.find({
        ...FUER_KASSE_PAYPAL,
        status:    { $nin: ['pending', 'awaiting_payment'] },
        createdAt: { $gte: from, $lt: to }
      }).sort({ createdAt: 1 });
      return res.json({ orders });
    }

    // ── Normalfall: heutige + laufende Bestellungen ──
    const orders  = await Order.find({ ...FUER_KASSE_PAYPAL, status:{ $nin:['pending'] } }).sort({ createdAt:-1 }).limit(300);
    const pending = await Order.find({ ...FUER_KASSE_PAYPAL, status:'pending' }).sort({ createdAt:1 });
    const today   = new Date(); today.setHours(0,0,0,0);
    const tod     = orders.filter(o => new Date(o.createdAt) >= today && o.status !== 'awaiting_payment');
    res.json({
      orders, pending,
      stats: {
        todayCount:   tod.length,
        todayRevenue: tod.filter(o=>o.status!=='cancelled').reduce((s,o)=>s+(o.total||0),0),
        totalRevenue: orders.reduce((s,o)=>s+(o.total||0),0),
        active:       orders.filter(o=>['confirmed','preparing'].includes(o.status)).length,
        done:         tod.filter(o=>['ready','delivered'].includes(o.status)).length,
        cancelled:    tod.filter(o=>o.status==='cancelled').length,
        unpaid:       orders.filter(o=>o.paymentStatus!=='paid'&&o.status!=='cancelled'&&o.status!=='awaiting_payment').length,
      }
    });
  } catch(e) { res.status(500).json({ message:'Fehler' }); }
});

// ── Bestellung BESTÄTIGEN (Annehmen + Zeit) ──────────────────────
app.patch('/api/admin/orders/:id/confirm', auth, async (req, res) => {
  try {
    const { estimatedMinutes } = req.body;
    const order = await Order.findByIdAndUpdate(req.params.id,
      { status:'confirmed', prepTime: estimatedMinutes||45 }, { new:true });
    if (!order) return res.status(404).json({ message:'Nicht gefunden' });
    // E-Mail + Druck auslösen
    await sendConfirmationEmail(order, estimatedMinutes);
    await sendRestaurantEmail(order);
    await triggerPrint(order);
    console.log(`✅ #${order.orderNum} bestätigt – ${estimatedMinutes} Min.`);
    res.json(order);
  } catch(e) { console.error(e); res.status(500).json({ message:'Fehler' }); }
});

// ── Status ändern ────────────────────────────────────────────────
app.patch('/api/admin/orders/:id/status', auth, async (req, res) => {
  try {
    const order = await Order.findByIdAndUpdate(req.params.id, { status:req.body.status }, { new:true });
    if (!order) return res.status(404).json({ message:'Nicht gefunden' });
    res.json(order);
  } catch(e) { res.status(500).json({ message:'Fehler' }); }
});

// ── Bezahlstatus togglen ─────────────────────────────────────────
app.patch('/api/admin/orders/:id/payment', auth, async (req, res) => {
  try {
    const order = await Order.findByIdAndUpdate(req.params.id,
      { paymentStatus:req.body.paymentStatus }, { new:true });
    if (!order) return res.status(404).json({ message:'Nicht gefunden' });
    res.json(order);
  } catch(e) { res.status(500).json({ message:'Fehler' }); }
});

// ── STORNIEREN (mit Auto-Refund bei Stripe & PayPal) ─────────────
app.delete('/api/admin/orders/:id', auth, async (req, res) => {
  try {
    const reason = req.body?.cancelReason || '';
    const order  = await Order.findByIdAndUpdate(req.params.id,
      { status:'cancelled', cancelReason:reason }, { new:true });
    if (!order) return res.status(404).json({ message:'Nicht gefunden' });

    let refundStatus = null;
    if (order.payment === 'stripe' && order.paymentStatus === 'paid' && order.stripePaymentIntentId) {
      try {
        // Direct Charge: Erstattung auf dem Konto des Ladens (dort liegt die Zahlung)
        const refund = order.stripeAccount
          ? await getStripe().refunds.create({ payment_intent: order.stripePaymentIntentId }, { stripeAccount: order.stripeAccount })
          : await getStripe().refunds.create({ payment_intent: order.stripePaymentIntentId });
        refundStatus = refund.status;
        await Order.findByIdAndUpdate(order._id, { paymentStatus:'refunded' });
        console.log(`💸 Stripe-Refund #${order.orderNum}: ${refund.status}`);
      } catch(e) { console.error('Stripe Refund Fehler:', e.message); refundStatus='failed'; }
    } else if (order.payment === 'paypal' && order.paymentStatus === 'paid' && order.paypalCaptureId) {
      try {
        const token  = await getPaypalAccessToken();
        const refund = await paypalApi(`/v2/payments/captures/${order.paypalCaptureId}/refund`, 'POST', token, {});
        refundStatus = refund.status;
        await Order.findByIdAndUpdate(order._id, { paymentStatus:'refunded' });
        console.log(`💸 PayPal-Refund #${order.orderNum}: ${refund.status}`);
      } catch(e) { console.error('PayPal Refund Fehler:', e.message); refundStatus='failed'; }
    }
    await sendCancellationEmail(order, reason, refundStatus);
    res.json({ success:true, order, refundStatus });
  } catch(e) { res.status(500).json({ message:'Fehler' }); }
});

// ── Bon nachdrucken ──────────────────────────────────────────────
app.post('/api/admin/orders/:id/print', auth, async (req, res) => {
  try {
    const order = await Order.findById(req.params.id);
    if (!order) return res.status(404).json({ message:'Nicht gefunden' });
    await triggerPrint(order);
    res.json({ success:true });
  } catch(e) { res.status(500).json({ message:'Druckfehler' }); }
});

// ── Verfügbarkeit (Sold-Out Toggle) ─────────────────────────────
app.get('/api/admin/availability', auth, async (req, res) => {
  try { res.json({ items: await Availability.find() }); }
  catch(e) { res.status(500).json({ message:'Fehler' }); }
});

app.patch('/api/admin/availability', auth, async (req, res) => {
  try {
    const { itemName, available } = req.body;
    if (!itemName) return res.status(400).json({ message:'itemName fehlt' });
    const doc = await Availability.findOneAndUpdate(
      { itemName }, { available }, { upsert:true, new:true });
    console.log(`${available?'✅':'❌'} "${itemName}" → ${available?'verfügbar':'ausverkauft'}`);
    res.json(doc);
  } catch(e) { res.status(500).json({ message:'Fehler' }); }
});

// ── Finanzübersicht ──────────────────────────────────────────────
app.get('/api/admin/finance', auth, async (req, res) => {
  try {
    const orders = await Order.find({ ...FUER_KASSE_PAYPAL, status:{ $in:['confirmed','preparing','ready','delivered'] } });
    const today  = new Date(); today.setHours(0,0,0,0);
    const wStart = new Date(); wStart.setDate(wStart.getDate() - wStart.getDay() + 1); wStart.setHours(0,0,0,0);
    const calc = list => {
      const brutto    = list.reduce((s,o)=>s+(o.total||0),0);
      const svcFees   = list.reduce((s,o)=>s+(o.serviceFee||0.99),0);
      return { count:list.length, brutto, svcFees, auszahlung: brutto-svcFees };
    };
    res.json({
      today: calc(orders.filter(o=>new Date(o.createdAt)>=today)),
      week:  calc(orders.filter(o=>new Date(o.createdAt)>=wStart)),
    });
  } catch(e) { res.status(500).json({ message:'Fehler' }); }
});

// ═══════════════════════════════════════════════════════════════
// E-MAIL FUNKTIONEN
// ═══════════════════════════════════════════════════════════════

const cleanName = n => n.replace(/[A-Z0-9](,[A-Z0-9])+$/, '').trimEnd();

async function sendCouponRaffleEmail(order) {
  if (!order.coupon || order.coupon.toUpperCase() !== 'ROLLNCONE') return;
  const now = new Date();
  const start = new Date('2026-05-19T00:00:00+02:00');
  const end   = new Date('2026-06-02T23:59:59+02:00');
  if (now < start || now > end) return;
  if (!order.customer?.email) return;
  const resend = getResend();
  if (!resend) return;

  const firstName = (order.customer.first || 'Kunde');
  const email = order.customer.email;
  const nowFormatted = now.toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric' });

  const html = `<!DOCTYPE html>
<html lang="de">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#fff9f5;font-family:Arial,Helvetica,sans-serif;">
<div style="max-width:580px;margin:0 auto;background:#ffffff;border-radius:16px;overflow:hidden;box-shadow:0 4px 24px rgba(0,0,0,0.08);">
  <div style="background:linear-gradient(135deg,#ff6b35 0%,#ff4b8b 50%,#a855f7 100%);padding:40px 30px;text-align:center;">
    <div style="font-size:52px;margin-bottom:8px;">🍦</div>
    <h1 style="color:#fff;margin:0;font-size:28px;font-weight:900;letter-spacing:-0.5px;">Roll N Cone</h1>
    <p style="color:rgba(255,255,255,0.85);margin:6px 0 0;font-size:14px;letter-spacing:1px;text-transform:uppercase;">× Pizzeria Amoura</p>
  </div>
  <div style="background:#fff3e0;padding:18px 30px;text-align:center;border-bottom:2px dashed #ffcc80;">
    <p style="margin:0;font-size:22px;font-weight:900;color:#e65100;">🎉 Du bist dabei!</p>
    <p style="margin:4px 0 0;font-size:14px;color:#bf360c;">Deine Teilnahme an der Verlosung wurde erfolgreich registriert.</p>
  </div>
  <div style="padding:30px 30px 20px;">
    <p style="font-size:16px;color:#333;margin:0 0 16px;">Hallo <strong>${firstName}</strong>,</p>
    <p style="font-size:14px;color:#555;line-height:1.7;margin:0 0 20px;">
      mit deiner Bestellung bei <strong>Pizzeria Amoura</strong> und dem Code <strong style="color:#ff4b8b;font-size:16px;letter-spacing:2px;">ROLLNCONE</strong> hast du erfolgreich an unserer Kooperations-Verlosung mit <strong>Roll N Cone</strong> teilgenommen.
    </p>
    <div style="background:linear-gradient(135deg,#fff0fb,#fff8f0);border:2px solid #ffd6f0;border-radius:14px;padding:22px;text-align:center;margin-bottom:22px;">
      <p style="margin:0 0 8px;font-size:13px;color:#888;text-transform:uppercase;letter-spacing:1px;">Du kannst gewinnen</p>
      <p style="margin:0;font-size:22px;font-weight:900;color:#a855f7;">🍦 Kostenloses Roll N Cone Erlebnis</p>
      <p style="margin:8px 0 0;font-size:13px;color:#666;">Inkl. deiner Lieblings-Kreation nach Wahl</p>
    </div>
    <div style="background:#f9f9f9;border-radius:10px;padding:16px 20px;margin-bottom:22px;">
      <p style="margin:0 0 8px;font-size:13px;font-weight:700;color:#333;">📋 Deine Teilnahme im Überblick</p>
      <table style="width:100%;font-size:13px;color:#555;border-collapse:collapse;">
        <tr><td style="padding:4px 0;color:#888;">Teilnahmedatum</td><td style="text-align:right;font-weight:600;">${nowFormatted}</td></tr>
        <tr><td style="padding:4px 0;color:#888;">Bestellung</td><td style="text-align:right;font-weight:600;">#${order.orderNum}</td></tr>
        <tr><td style="padding:4px 0;color:#888;">Code</td><td style="text-align:right;font-weight:600;color:#ff4b8b;">ROLLNCONE</td></tr>
        <tr><td style="padding:4px 0;color:#888;">E-Mail</td><td style="text-align:right;font-weight:600;">${email}</td></tr>
      </table>
    </div>
    <p style="font-size:13px;color:#777;line-height:1.7;margin:0 0 20px;">
      Der Gewinner wird direkt per E-Mail benachrichtigt. Viel Glück! 🍀
    </p>
  </div>
  <div style="background:linear-gradient(135deg,#ff6b35,#ff4b8b);padding:20px 30px;text-align:center;">
    <p style="color:#fff;margin:0 0 6px;font-size:13px;font-weight:700;text-transform:uppercase;letter-spacing:1px;">Unsere Kooperationspartner</p>
    <p style="color:rgba(255,255,255,0.9);margin:0;font-size:14px;">🍦 Roll N Cone – Frische Eiscreme-Rollen & Waffelkegel</p>
    <a href="https://www.rollncone.de" style="color:#fff;font-size:12px;opacity:0.8;text-decoration:underline;">www.rollncone.de</a>
  </div>
  <div style="background:#f7f3ee;padding:14px 30px;text-align:center;">
    <p style="margin:0;font-size:11px;color:#aaa;">Pizzeria Amoura · Oststraße 48 · 59269 Beckum · Tel: 02521 / 829 06 00</p>
  </div>
</div>
</body>
</html>`;

  try {
    await resend.emails.send({
      from:    process.env.EMAIL_FROM || 'bestellungen@pizzeria-amoura.de',
      to:      email,
      bcc:     'rachmanfalah5@gmail.com',
      subject: '🎉 Du nimmst an der Roll N Cone Verlosung teil! – Pizzeria Amoura',
      html
    });
    console.log(`🎟️ Verlosungs-Mail → ${email} (Bestellung #${order.orderNum})`);
  } catch(e) { console.error('Coupon-Mail Fehler:', e); }
}

async function sendConfirmationEmail(order, mins) {
  if (!process.env.RESEND_API_KEY || !order.customer?.email) return;
  const m    = mins || order.prepTime || (order.mode==='lieferung'?45:20);
  const addr = order.mode==='lieferung'
    ? `${order.customer.street} ${order.customer.house}, ${order.customer.city}`
    : 'Oststraße 48, 59269 Beckum';
  const rows = (order.items||[]).map(i => {
    const extras = (i.extraDetails||[]).map(e => `<div style="font-size:11px;color:#888;padding-left:8px">↳ ${e.name}${e.price>0?' (+'+e.price.toFixed(2).replace('.',',')+'€)':''}</div>`).join('');
    return `<tr><td style="padding:4px 8px;vertical-align:top">${i.qty}×</td><td style="padding:4px 8px">${cleanName(i.name)}${i.note?' <em>('+i.note+')</em>':''}${extras}</td><td style="padding:4px 8px;text-align:right;vertical-align:top">${(i.price*i.qty).toFixed(2).replace('.',',')} €</td></tr>`;
  }).join('');
  try {
    await getResend()?.emails.send({
      from: process.env.EMAIL_FROM || 'bestellungen@pizzeria-amoura.de',
      to:   order.customer.email,
      subject: `✅ Bestellung #${order.orderNum} bestätigt – Pizzeria Amoura`,
      html: `<div style="font-family:Arial,sans-serif;max-width:560px;margin:0 auto">
        <div style="background:#8b1d1d;color:#fff;padding:22px;text-align:center">
          <h1 style="margin:0;font-size:22px">🍕 Pizzeria Amoura</h1>
          <p style="margin:4px 0 0;opacity:.8;font-size:13px">Oststraße 48 · 59269 Beckum</p>
        </div>
        <div style="padding:26px 22px">
          <h2 style="color:#8b1d1d;margin:0 0 14px">Bestellung #${order.orderNum} bestätigt ✅</h2>
          <p>Hallo <strong>${order.customer.first}</strong>, deine Bestellung ist in der Küche!</p>
          <div style="background:#fff8f0;border-left:4px solid #d4a76a;padding:12px 16px;border-radius:0 8px 8px 0;margin:14px 0">
            <p style="margin:0 0 4px;font-weight:bold">${order.mode==='lieferung'?'🛵 Lieferung':'🏃 Abholung'}</p>
            <p style="margin:0;font-size:13px;color:#666">${addr}</p>
            <p style="margin:4px 0 0;font-size:15px;font-weight:bold;color:#8b1d1d">⏱ Voraussichtlich ~${m} Minuten</p>
          </div>
          <table style="width:100%;border-collapse:collapse;font-size:13px;margin:14px 0">
            <thead><tr style="border-bottom:2px solid #eee"><th align="left" style="padding:4px 8px">Menge</th><th align="left" style="padding:4px 8px">Artikel</th><th align="right" style="padding:4px 8px">Preis</th></tr></thead>
            <tbody>${rows}</tbody>
          </table>
          <div style="border-top:1px solid #eee;padding-top:10px;font-size:13px">
            <div style="display:flex;justify-content:space-between;color:#666;margin:3px 0"><span>Zwischensumme</span><span>${(order.subtotal||0).toFixed(2).replace('.',',')} €</span></div>
            ${order.deliveryFee>0?`<div style="display:flex;justify-content:space-between;color:#666;margin:3px 0"><span>Liefergebühr</span><span>${order.deliveryFee.toFixed(2).replace('.',',')} €</span></div>`:''}
            <div style="display:flex;justify-content:space-between;color:#666;margin:3px 0"><span>Servicegebühr</span><span>${(order.serviceFee||0.99).toFixed(2).replace('.',',')} €</span></div>
            <div style="display:flex;justify-content:space-between;font-weight:bold;font-size:15px;border-top:2px solid #8b1d1d;padding-top:8px;margin-top:6px"><span>Gesamt</span><span style="color:#8b1d1d">${(order.total||0).toFixed(2).replace('.',',')} €</span></div>
          </div>
          <p style="font-size:13px;color:#666;margin-top:14px">
            Zahlung: ${order.payment==='stripe'?'💳 Online (Stripe)':order.payment==='paypal'?'💙 PayPal':order.payment==='karte'?'💳 EC-Karte':'💵 Barzahlung'} ·
            ${order.paymentStatus==='paid'?'✅ Bereits bezahlt':'💵 Bitte bereithalten'}
          </p>
          ${order.note?`<p style="background:#fff3ea;padding:10px;border-radius:6px;font-size:13px">📝 Anmerkung: ${order.note}</p>`:''}
        </div>
        <div style="background:#f7f3ee;padding:14px;text-align:center;font-size:11px;color:#999">Pizzeria Amoura · Oststraße 48 · 59269 Beckum · Tel: 02521 / 829 06 00</div>
      </div>`
    });
    console.log(`📧 Bestätigung → ${order.customer.email}`);
  } catch(e) { console.error('Mail Fehler:', e); }
}

async function sendRestaurantEmail(order) {
  if (!process.env.RESTAURANT_EMAIL) return;
  const items = (order.items||[]).map(i=>{
    const base = `${i.qty}× ${cleanName(i.name)}${i.note?' ('+i.note+')':''}`;
    const extras = (i.extraDetails||[]).map(e=>`   ↳ ${e.name}${e.price>0?' (+'+e.price.toFixed(2)+'€)':''}`).join('\n');
    return extras ? base+'\n'+extras : base;
  }).join('\n');
  try {
    await getResend()?.emails.send({
      from: process.env.EMAIL_FROM||'bestellungen@pizzeria-amoura.de',
      to:   process.env.RESTAURANT_EMAIL,
      subject: `🔔 Bestellung #${order.orderNum} – ${order.mode==='lieferung'?'Lieferung':'Abholung'}`,
      html: `<pre style="font-family:monospace;font-size:13px">BESTELLUNG #${order.orderNum} · ${order.source==='pos'?'POS':'ONLINE'}
═══════════════════════════════
Art:    ${order.mode==='lieferung'?'🛵 LIEFERUNG':'🏃 ABHOLUNG'}
Kunde:  ${order.customer?.first} ${order.customer?.last}
Tel:    ${order.customer?.phone||'–'}
${order.mode==='lieferung'?`Adresse: ${order.customer?.street} ${order.customer?.house}, ${order.customer?.city}`:''}

ARTIKEL:
${items}

Zwischensumme: ${(order.subtotal||0).toFixed(2)} €
${order.deliveryFee?`Liefergebühr:  ${order.deliveryFee.toFixed(2)} €`:''}
Servicegebühr: ${(order.serviceFee||0.99).toFixed(2)} €
GESAMT:        ${(order.total||0).toFixed(2)} €

Zahlung: ${order.payment==='stripe'?'KREDITKARTE':order.payment==='paypal'?'PAYPAL':order.payment==='karte'?'EC-KARTE':'BAR'} – ${order.paymentStatus==='paid'?'✅ BEZAHLT':'❌ NOCH OFFEN'}
${order.note?`Anmerkung: ${order.note}`:''}</pre>`
    });
  } catch(e) { console.error('Restaurant Mail:', e); }
}

async function sendCancellationEmail(order, reason, refundStatus) {
  if (!process.env.RESEND_API_KEY || !order.customer?.email) return;
  const isOnlineRefund = ['stripe','paypal'].includes(order.payment) && order.paymentStatus === 'refunded';
  const refundHtml = isOnlineRefund
    ? `<div style="background:#e8f5e9;border:1px solid #a5d6a7;border-radius:8px;padding:12px;margin:14px 0">
        <strong style="color:#2e7d32">💸 Rückerstattung eingeleitet</strong><br>
        <span style="font-size:13px;color:#555">Der Betrag von ${(order.total||0).toFixed(2).replace('.',',')} € wird in 5–10 Werktagen zurückgebucht.</span>
       </div>` : '';
  try {
    await getResend()?.emails.send({
      from: process.env.EMAIL_FROM||'bestellungen@pizzeria-amoura.de',
      to:   order.customer.email,
      subject: `❌ Bestellung #${order.orderNum} storniert – Pizzeria Amoura`,
      html: `<div style="font-family:Arial,sans-serif;max-width:560px;margin:0 auto">
        <div style="background:#8b1d1d;color:#fff;padding:22px;text-align:center"><h1 style="margin:0">🍕 Pizzeria Amoura</h1></div>
        <div style="padding:26px 22px">
          <h2>Bestellung #${order.orderNum} storniert</h2>
          <p>Hallo <strong>${order.customer.first}</strong>, deine Bestellung wurde leider storniert.</p>
          ${reason?`<div style="background:#fff3ea;border-radius:8px;padding:12px;margin:14px 0"><strong>Grund:</strong> ${reason}</div>`:''}
          ${refundHtml}
          <p>Bei Fragen: <strong>02521 / 829 06 00</strong></p>
        </div>
      </div>`
    });
  } catch(e) { console.error('Storno Mail:', e); }
}

// ═══════════════════════════════════════════════════════════════
// PRINTNODE
// ═══════════════════════════════════════════════════════════════

async function triggerPrint(order) {
  if (!process.env.PRINTNODE_API_KEY || !process.env.PRINTNODE_PRINTER_ID) return;
  try { const p = require('./printnode-helper'); await p.printOrder(order); }
  catch(e) { console.error('PrintNode:', e); }
}

// ═══════════════════════════════════════════════════════════════
// AUTO-STATUS (Cron – jede Minute, Öffnungszeiten Deutschland)
// ═══════════════════════════════════════════════════════════════

function calcAutoMode() {
  // Deutsche Zeit berechnen
  const deTime = new Date().toLocaleString('de-DE', { timeZone: 'Europe/Berlin' });
  const parts  = deTime.match(/(\d+)\.(\d+)\.(\d+),\s*(\d+):(\d+)/);
  if (!parts) return 'geschlossen';
  const day  = parseInt(parts[1]);
  const mon  = parseInt(parts[2]);
  const year = parseInt(parts[3]);
  const h    = parseInt(parts[4]);
  const m    = parseInt(parts[5]);
  const mins = h * 60 + m;

  // Wochentag berechnen (0=So, 1=Mo, ..., 6=Sa)
  const wd = new Date(year, mon - 1, day).getDay();

  // Samstag: 17:00–22:00
  if (wd === 6) {
    return (mins >= 17*60 && mins < 22*60) ? 'online' : 'geschlossen';
  }

  // Sonntag: 12:00–14:00 & 16:00–22:00
  if (wd === 0) {
    const session1 = mins >= 12*60 && mins < 14*60;
    const session2 = mins >= 16*60 && mins < 22*60;
    return (session1 || session2) ? 'online' : 'geschlossen';
  }

  // Mo, Mi, Do, Fr: 11:30–14:00 & 17:00–22:00
  const session1 = mins >= 11*60+30 && mins < 14*60;
  const session2 = mins >= 17*60    && mins < 22*60;
  return (session1 || session2) ? 'online' : 'geschlossen';
}

cron.schedule('* * * * *', async () => {
  try {
    const s = await Settings.findById('restaurant');
    if (s && s.manualOverride) return; // Manuell gesetzt – nicht überschreiben
    const autoMode = calcAutoMode();
    await Settings.findByIdAndUpdate('restaurant',
      { mode: autoMode, isOpen: autoMode === 'online' },
      { upsert: true, new: true }
    );
  } catch(e) { console.error('Auto-Status Fehler:', e); }
});

// ── Wachhund: bezahlt, aber unsichtbar ──────────────────────────
// Eine Kartenzahlung wird erst zur Bestellung, wenn Stripes Webhook sie
// meldet. Bricht diese Kette, bleibt die Bestellung auf `awaiting_payment`
// stehen: Der Gast hat gezahlt, die Kueche sieht nichts, und nichts meldet
// sich. Genau das ist Ararat, Amoura und Vorhelm von April bis September 2026
// passiert - allein in den letzten 30 Tagen 18 Zahlungen ueber 757,91 €.
//
// Der Wachhund schaut alle fuenf Minuten nach Bestellungen, die laenger als
// zehn Minuten warten, fragt bei Stripe nach und holt sie nach. Er ist
// Rettung und Alarm zugleich: Das Geschaeft laeuft mit Verspaetung weiter,
// und es faellt trotzdem auf, statt monatelang unbemerkt zu bleiben.
const WACHHUND_MINUTEN = 10;
// Obere Altersgrenze, und die ist nicht optional. Ohne sie greift der
// Wachhund beim ersten Lauf nach JEDER haengenden Bestellung - bei Ararat,
// Amoura und Vorhelm also nach allem seit April. Die Liste der eingehenden
// Bestellungen (damals im Web-Dashboard) hat keine Datumsgrenze und sortiert die aeltesten
// nach oben: Mitten im Betrieb stuende dort eine Wand aus Monate alten
// "neuen" Bestellungen, jede mit Alarmton. Und weil "pending" im Umsatz
// zaehlt, aenderten sich rueckwirkend Berichte und Gebuehren.
//
// Nach zwei Stunden wartet kein Gast mehr. Aeltere Faelle sind Aufraeumarbeit
// und brauchen eine Entscheidung, keinen Automaten.
const WACHHUND_HOECHSTENS_STUNDEN = 2;

cron.schedule('*/5 * * * *', async () => {
  if (mongoose.connection.readyState !== 1) return;
  let stripe;
  try { stripe = getStripe(); } catch { return; }   // ohne Stripe kein Wachhund

  try {
    const grenze = new Date(Date.now() - WACHHUND_MINUTEN * 60 * 1000);
    const haengend = await Order.find({
      status: 'awaiting_payment', payment: 'stripe',
      createdAt: { $lt: grenze, $gt: new Date(Date.now() - WACHHUND_HOECHSTENS_STUNDEN * 3600 * 1000) },
      nachgeholt: { $ne: true },
    }).limit(50);
    if (!haengend.length) return;

    const geholt = [];
    for (const order of haengend) {
      try {
        const sitzung = await sitzungAbrufen(stripe, order.stripeSessionId, order.stripeAccount);
        if (sitzung.payment_status !== 'paid') continue;   // Gast hat abgebrochen
        // Atomar und nur aus awaiting_payment heraus: Hat verify-payment oder
        // der Webhook zwischen Suche und hier schon verbucht, gibt es nichts
        // nachzuholen - und auch keinen Fehlalarm.
        const nachgeholt = await Order.findOneAndUpdate(
          { _id: order._id, status: 'awaiting_payment' },
          { $set: { paymentStatus: 'paid', status: 'pending', nachgeholt: true,
                    ...(sitzung.payment_intent && { stripePaymentIntentId: sitzung.payment_intent }) } },
          { new: true });
        if (!nachgeholt) continue;
        geholt.push(nachgeholt);
        console.error(`🚨 Wachhund: #${order.orderNum} war bezahlt und unsichtbar - jetzt auf pending`);
        stripeGebuehrNachlesen(nachgeholt);   // ohne await, nur Direct-Bestellungen
        // Wie Webhook und verify-payment: eine eingeloeste Stempelpraemie verbuchen.
        await consumeStampRewardOnce(nachgeholt);
      } catch (e) {
        console.warn(`Wachhund uebersprungen #${order.orderNum}: ${e.message}`);
      }
    }
    if (geholt.length) await wachhundMelden(geholt);
  } catch (e) { console.error('Wachhund Fehler:', e.message); }
});

// ── PayPal: Wachhund und Aufraeumen (alle 5 Minuten) ─────────────
// Gegenstueck zu Stripe-Wachhund und checkout.session.expired (paypal-direkt.js,
// wachhundLauf): Bei PayPal bezahlt oder freigegeben, hier aber noch awaiting_payment
// -> einziehen/einbuchen (nachgeholt, Alarm-Mail). Nie bezahlt -> nach einer Stunde
// abgeschlossen wie eine abgelaufene Stripe-Zahlung. Ohne PayPal-Zugang wird nur nach
// einem Tag abgeschlossen. Laeuft auch, wenn Stripe nicht eingerichtet ist. Fasst nur
// payment 'paypal' an; der Stripe-Wachhund oben nur payment 'stripe', das Aufraeumen
// (*/15) alles ausser 'paypal'.
cron.schedule('*/5 * * * *', async () => {
  if (mongoose.connection.readyState !== 1) return;
  try {
    const F = PaypalDirekt.FRISTEN;
    const offen = await Order.find({
      status: 'awaiting_payment', payment: 'paypal',
      createdAt: { $lt: new Date(Date.now() - F.wachhundMinuten * 60 * 1000),
                   $gt: new Date(Date.now() - F.hoechstensTage * 24 * 3600 * 1000) },
    }).sort({ createdAt: 1 }).limit(50);
    if (!offen.length) return;
    const client = PaypalDirekt.paypalKonfiguration(process.env).zugang ? paypalClient() : null;
    const { nachgeholt } = await PaypalDirekt.wachhundLauf({
      orders: offen, client, speicher: paypalSpeicher({ nachgeholt: true }) });
    if (nachgeholt.length) await wachhundMelden(nachgeholt, { anbieter: 'PayPal' });
  } catch (e) { console.error('PayPal-Wachhund Fehler:', e.message); }
});

// ── PayPal-Webhook sicherstellen (alle 5 Minuten, nur wenn faellig) ──
// Holt einen gescheiterten Versuch nach Ablauf der Pause nach und bestaetigt den
// gemerkten Webhook alle 12 Stunden. Ohne Schluessel oder ohne PAYPAL_ENV=live: nichts.
cron.schedule('*/5 * * * *', () => { paypalWebhook.anstossen(); });

// Die Meldung geht an beide: der Betreiber muss wissen, dass die Zahlkette
// klemmt, und das Restaurant, dass ein Gast seit zehn Minuten wartet.
async function wachhundMelden(bestellungen, { anbieter = 'Stripe' } = {}) {
  const resend = getResend();
  if (!resend) { console.error('🚨 Wachhund: kein RESEND_API_KEY - Alarm bleibt ungesendet'); return; }
  const empfaenger = [process.env.OWNER_EMAIL, process.env.RESTAURANT_EMAIL].filter(Boolean);
  if (!empfaenger.length) { console.error('🚨 Wachhund: kein Empfaenger gesetzt'); return; }

  const zeilen = bestellungen.map(o =>
    `<tr><td style="padding:4px 12px 4px 0">#${o.orderNum}</td>` +
    `<td style="padding:4px 12px 4px 0">${Number(o.total || 0).toFixed(2).replace('.', ',')} €</td>` +
    `<td style="padding:4px 0;color:#666">${new Date(o.createdAt).toLocaleString('de-DE', { timeZone: 'Europe/Berlin' })}</td></tr>`).join('');

  const { error } = await resend.emails.send({
    from: process.env.EMAIL_FROM,
    to: empfaenger,
    subject: `🚨 ${bestellungen.length} bezahlte Bestellung${bestellungen.length > 1 ? 'en' : ''} war${bestellungen.length > 1 ? 'en' : ''} unsichtbar`,
    html: `<div style="font-family:Arial,sans-serif;max-width:560px;color:#222">
      <h2 style="font-size:18px;margin:0 0 8px">Bezahlt, aber nicht in der App angekommen</h2>
      <p style="margin:0 0 12px">Diese Bestellung${bestellungen.length > 1 ? 'en' : ''} stand${bestellungen.length > 1 ? 'en' : ''}
      laenger als ${WACHHUND_MINUTEN} Minuten auf "wartet auf Zahlung", obwohl bei ${anbieter} bezahlt wurde.
      Sie wurde${bestellungen.length > 1 ? 'n' : ''} soeben nachgeholt und ist jetzt in der App sichtbar.</p>
      <table style="font-size:14px;border-collapse:collapse">${zeilen}</table>
      <p style="margin:16px 0 0;font-size:13px;color:#666">${anbieter === 'PayPal'
        ? `Der Gast wartet entsprechend laenger. Weder die Rueckkehr des Gastes noch der PayPal-Webhook
        hat die Zahlung gemeldet. Pruefen: PayPal-Zustand unter GET /api/admin/paypal (Webhook vorhanden?),
        Webhook-Adresse ${PAYPAL_WEBHOOK_ADRESSE.url || API_BASIS + '/api/paypal-webhook'} in der PayPal-App des Ladens
        mit den Ereignissen CHECKOUT.ORDER.APPROVED und PAYMENT.CAPTURE.COMPLETED.`
        : `
        Der Gast wartet entsprechend laenger. Ursache ist fast immer der Stripe-Webhook:
        falsche Adresse, abgeschalteter Endpunkt oder ein Signaturgeheimnis, das mit
        <code>we_</code> statt <code>whsec_</code> beginnt. Pruefen mit
        <code>zahlkette-pruefen.js</code> aus dem Betriebs-Skill.`}</p></div>`,
  });
  if (error) console.error('🚨 Wachhund: Alarm-Mail fehlgeschlagen:', error.message || error);
  else console.error(`🚨 Wachhund: Alarm an ${empfaenger.join(', ')} gesendet`);
}

// ── Echte Stripe-Gebuehr nachholen (nur mit STRIPE_DIREKT_KONTO) ──
// Direkt nach der Zahlung kennt Stripe die Gebuehr manchmal noch nicht, oder die
// Abfrage scheitert. Alle 30 Minuten werden bis zu 20 bezahlte Direct-Bestellungen
// der letzten 14 Tage ohne Gebuehr nachgelesen. Ohne Treffer bleibt sie in den
// Berichten "noch nicht bekannt".
cron.schedule('*/30 * * * *', async () => {
  if (!process.env.STRIPE_DIREKT_KONTO || mongoose.connection.readyState !== 1) return;
  try {
    const offen = await Order.find({
      payment: 'stripe', stripeAccount: { $exists: true, $nin: [null, ''] },
      stripePaymentIntentId: { $exists: true, $nin: [null, ''] },
      stripeGebuehrCent: { $exists: false }, paymentStatus: { $in: ['paid', 'refunded'] },
      createdAt: { $gt: new Date(Date.now() - 14 * 24 * 3600 * 1000) },
    }).limit(20);
    for (const o of offen) await stripeGebuehrNachlesen(o);
  } catch (e) { console.error('Stripe-Gebuehr nachholen Fehler:', e.message); }
});

// Cleanup: verwaiste „awaiting_payment"-Bestellungen (abgebrochene Stripe-Zahlung) nach 1 h entfernen
// PayPal-Bestellungen nicht: die schliesst der PayPal-Wachhund ab (eine freigegebene Zahlung
// darf er bis 2 Stunden nach der Bestellung noch einziehen). Fuer alle anderen wie bisher.
cron.schedule('*/15 * * * *', async () => {
  try {
    const cutoff = new Date(Date.now() - 60 * 60 * 1000);
    const r = await Order.deleteMany({ status: 'awaiting_payment', payment: { $ne: 'paypal' }, createdAt: { $lt: cutoff } });
    if (r.deletedCount) console.log(`🧹 ${r.deletedCount} verwaiste awaiting_payment-Bestellungen entfernt`);
  } catch(e) { console.error('Cleanup awaiting_payment Fehler:', e); }
});

// ═══════════════════════════════════════════════════════════════
// WOCHENBERICHT + RECHNUNG (Cron – jeden Sonntag 23:59)
// ═══════════════════════════════════════════════════════════════

// PDF-Generator Helper
function generatePdf(buildFn) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ margin: 50, size: 'A4' });
    const chunks = [];
    doc.on('data', chunk => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    buildFn(doc);
    doc.end();
  });
}

// ─── PDF Layout-Helpers ───────────────────────────────────────────────────
const PDF_M  = 50;
const PDF_W  = 495;
const PDF_PW = 595;
const PDF_FT = 790; // Unterkante fuer Tabellenzeilen. Der Textbereich endet bei page.height-50 = 791,9;
                    // reicht eine Zeile darueber, bricht pdfkit selbst um und jede Zelle landet auf eigener Seite.
const PDF_SV = 0.99;
const PDF_BASE = 150; // monatliche Grundgebühr (Fixmodell: 150 € + Servicegebühr/Bestellung)
const PDF_DOMAIN = 20; // monatliche Domain-Kosten, separat ueber Lexware (Abed, 01.11.2026)
const pdfFmt = n => n.toFixed(2).replace('.', ',') + ' €';

function pdfColorBox(doc, title, sub, color = '#8b1d1d', h = 70) {
  doc.rect(0, 0, PDF_PW, h).fill(color);
  doc.font('Helvetica-Bold').fontSize(20).fillColor('#fff').text(title, PDF_M, 18);
  if (sub) doc.font('Helvetica').fontSize(9).fillColor('rgba(255,255,255,0.75)').text(sub, PDF_M, 44);
  doc.y = h + 12;
}

function pdfHr(doc, color = '#ddd', lw = 0.5) {
  doc.moveTo(PDF_M, doc.y).lineTo(PDF_M + PDF_W, doc.y).strokeColor(color).lineWidth(lw).stroke();
  doc.y += lw + 3;
}

function pdfKacheln(doc, items) {
  const kW = Math.floor((PDF_W - (items.length - 1) * 8) / items.length);
  const top = doc.y;
  items.forEach(([label, value, color], i) => {
    const x = PDF_M + i * (kW + 8);
    doc.rect(x, top, kW, 46).fill(color);
    doc.font('Helvetica').fontSize(7.5).fillColor('#ffffff', 0.75).text(label, x + 8, top + 8, { width: kW - 12 }); // pdfkit kennt kein rgba()
    doc.font('Helvetica-Bold').fontSize(14).fillColor('#fff', 1).text(value, x + 8, top + 22, { width: kW - 12 });
  });
  doc.y = top + 54;
}

// Zeichnet alle Zellen auf derselben Baseline (top+5) - die x/width-Bereiche
// der Zellen duerfen sich daher NICHT ueberlappen, sonst ueberdrucken sie sich.
// Zell-Tupel: [text, x, width, align]
function pdfTableRow(doc, cells, shade, bold = false) {
  const top = doc.y;
  if (shade) doc.rect(PDF_M, top, PDF_W, 20).fill('#f5f7fa');
  cells.forEach(([txt, x, w, align]) => {
    const opts = align ? { width: w, align } : { width: w };
    (bold ? doc.font('Helvetica-Bold') : doc.font('Helvetica'))
      .fontSize(9.5).fillColor('#222').text(txt, x, top + 5, opts);
  });
  doc.y = top + 20;
}

// Ohne Gastnamen: Die Berichte gehen per Mail an Inhaber und teils an den Steuerberater, dafuer reicht die
// Bestellnummer (Datenminimierung, Abed 01.11.2026). Name und Kontaktdaten stehen nur in der App.
function pdfKundenliste(doc, orders) {
  function drawGroup(label, color, list) {
    if (!list.length) return;
    // Gruppenkopf + Spaltenkopf + erste Zeilen zusammenhalten
    if (doc.y > PDF_FT - 90) { doc.addPage(); doc.y = PDF_M; }
    const gy = doc.y;
    doc.rect(PDF_M, gy, PDF_W, 22).fill(color);
    doc.font('Helvetica-Bold').fontSize(10).fillColor('#fff').text(label, PDF_M + 8, gy + 6, { width: PDF_W - 16 });
    doc.y = gy + 22 + 2;
    const hy = doc.y;
    doc.rect(PDF_M, hy, PDF_W, 16).fill('#eaeef3');
    [['#', PDF_M+2, 30, 'left'], ['Datum', PDF_M+34, 40, 'left'],
     ['Art', PDF_M+76, 80, 'left'], ['Betrag', PDF_M+2, PDF_W-4, 'right']
    ].forEach(([h, x, w, a]) => doc.font('Helvetica-Bold').fontSize(8).fillColor('#444').text(h, x, hy+4, { width:w, align:a }));
    doc.y = hy + 16 + 2;
    let sub = 0;
    list.forEach((o, i) => {
      // letzte Zeile nicht ohne ihre Summenzeile (20 pt) auf der alten Seite lassen
      if (doc.y > PDF_FT - (i === list.length - 1 ? 44 : 24)) { doc.addPage(); doc.y = PDF_M; }
      const date = new Date(o.createdAt).toLocaleDateString('de-DE', { day:'2-digit', month:'2-digit' }); // liefert schon "13.10."
      const modeStr = o.mode === 'lieferung' ? 'Lieferung' : 'Abholung';
      const ry = doc.y;
      if (i % 2 === 0) doc.rect(PDF_M, ry, PDF_W, 18).fill('#fafafa');
      doc.font('Helvetica').fontSize(9).fillColor('#222')
        .text(`${o.orderNum}`, PDF_M+2,   ry+4, { width:30 })
        .text(date,            PDF_M+34,  ry+4, { width:40 })
        .text(modeStr,         PDF_M+76,  ry+4, { width:80 });
      doc.font('Helvetica-Bold').fontSize(9).fillColor('#222')
        .text(pdfFmt(o.total||0), PDF_M+2, ry+4, { width:PDF_W-4, align:'right' });
      doc.y = ry + 18;
      sub += (o.total||0);
    });
    if (doc.y > PDF_FT - 24) { doc.addPage(); doc.y = PDF_M; }
    const sy = doc.y;
    doc.save().fillOpacity(0.16).rect(PDF_M, sy, PDF_W, 20).fill(color).restore(); // heller Ton der Gruppenfarbe
    doc.font('Helvetica').fontSize(9).fillColor('#333').text(`Summe ${label}:`, PDF_M+8, sy+5);
    doc.font('Helvetica-Bold').fontSize(10).fillColor('#333').text(pdfFmt(sub), PDF_M+2, sy+5, { width:PDF_W-4, align:'right' });
    doc.y = sy + 20 + 10;
  }
  drawGroup('Barzahlung', '#8b1d1d', orders.filter(o => o.payment === 'bar'));
  drawGroup('Online-Zahlung (Stripe)', '#276749', orders.filter(o => o.payment === 'stripe' && !stripeDirekt.istDirektBestellung(o)));
  drawGroup('Online-Zahlung (Ihr Stripe-Konto)', '#1f5f4a', orders.filter(stripeDirekt.istDirektBestellung));
  drawGroup('PayPal (Ihr PayPal-Konto)', '#003087', orders.filter(o => o.payment === 'paypal'));
  drawGroup('EC-Karte', '#555555', orders.filter(o => o.payment === 'karte'));
}

// Stornierte Bestellungen des Zeitraums - fuer den Nachweis gegenueber Inhaber und Steuerberater (Abed, 25.10.2026).
// Zaehlen nicht zum Umsatz und nicht zu den Gebuehren, stehen aber vollstaendig im Bericht. Steht keine im Zeitraum,
// sagt der Bericht das ausdruecklich, statt den Abschnitt wegzulassen. Abgebrochene Online-Zahlungen (nie bezahlt,
// Stripe setzt sie auf cancelled) sind keine Stornos und bleiben draussen (Abed, 25.10.).
function pdfStornoliste(doc, alle) {
  const stornos = alle.filter(o => !(['stripe','paypal'].includes(o.payment) && !['paid','refunded'].includes(o.paymentStatus)));
  if (doc.y > PDF_FT - 90) { doc.addPage(); doc.y = PDF_M; }
  doc.font('Helvetica-Bold').fontSize(10).fillColor('#1a1a2e').text('STORNIERUNGEN', PDF_M, doc.y);
  doc.y += 12;
  if (!stornos.length) {
    doc.font('Helvetica').fontSize(9).fillColor('#555').text('Keine stornierten Bestellungen im Zeitraum.', PDF_M + 8, doc.y);
    doc.y += 18;
    return;
  }
  const zeit = d => new Date(d).toLocaleString('de-DE', { day:'2-digit', month:'2-digit', hour:'2-digit', minute:'2-digit', timeZone:'Europe/Berlin' }).replace(',', '');
  const zahlart = o => ({ bar:'Bar', karte:'EC-Karte', stripe:'Online', paypal:'PayPal' }[o.payment] || o.payment || '–')
    + (o.paymentStatus === 'refunded' ? ', erstattet' : '');
  const kurz = (s, n) => s.length > n ? s.substring(0, n - 1) + '…' : s; // eine Zeile je Storno, sonst ueberlappt die Summe
  const grund = o => kurz(o.cancelReason || '–', 40);
  const spalten = [['#', PDF_M+2, 30, 'left'], ['Bestellt', PDF_M+34, 62, 'left'], ['Storniert', PDF_M+98, 62, 'left'],
    ['Zahlart', PDF_M+162, 80, 'left'], ['Grund', PDF_M+244, 199, 'left'], ['Betrag', PDF_M+2, PDF_W-4, 'right']];
  const kopf = () => {
    const hy = doc.y;
    doc.rect(PDF_M, hy, PDF_W, 16).fill('#f3e3e3');
    spalten.forEach(([h, x, w, a]) => doc.font('Helvetica-Bold').fontSize(8).fillColor('#5a2a2a').text(h, x, hy+4, { width:w, align:a }));
    doc.y = hy + 16 + 2;
  };
  kopf();
  let summe = 0;
  stornos.forEach((o, i) => {
    if (doc.y > PDF_FT - (i === stornos.length - 1 ? 44 : 24)) { doc.addPage(); doc.y = PDF_M; kopf(); }
    const ry = doc.y;
    if (i % 2 === 0) doc.rect(PDF_M, ry, PDF_W, 18).fill('#fafafa');
    doc.font('Helvetica').fontSize(8).fillColor('#222')
      .text(`${o.orderNum}`,                PDF_M+2,   ry+5, { width:30, lineBreak:false })
      .text(zeit(o.createdAt),                PDF_M+34,  ry+5, { width:62, lineBreak:false })
      .text(zeit(o.updatedAt || o.createdAt), PDF_M+98,  ry+5, { width:62, lineBreak:false })
      .text(zahlart(o),                       PDF_M+162, ry+5, { width:80, lineBreak:false, ellipsis:true })
      .text(grund(o),                         PDF_M+244, ry+5, { width:199, lineBreak:false, ellipsis:true });
    doc.font('Helvetica-Bold').fontSize(8.5).fillColor('#222')
      .text(pdfFmt(o.total||0), PDF_M+2, ry+5, { width:PDF_W-4, align:'right', lineBreak:false });
    doc.y = ry + 18;
    summe += (o.total||0);
  });
  if (doc.y > PDF_FT - 24) { doc.addPage(); doc.y = PDF_M; }
  const sy = doc.y;
  doc.save().fillOpacity(0.16).rect(PDF_M, sy, PDF_W, 20).fill('#9b2c2c').restore();
  doc.font('Helvetica').fontSize(9).fillColor('#333').text(`Summe storniert (${stornos.length}, nicht im Umsatz):`, PDF_M+8, sy+5);
  doc.font('Helvetica-Bold').fontSize(10).fillColor('#333').text(pdfFmt(summe), PDF_M+2, sy+5, { width:PDF_W-4, align:'right' });
  doc.y = sy + 20 + 10;
}

// Abrechnung in Wochen- und Monatsbericht (Abed, 01.11.2026): Umsatz, dann alle Gebuehren des Zeitraums fuer alle
// Bestellungen, egal ob bar oder online bezahlt. FlueVate zieht sie vom Online-Geld bei Stripe ab; der Rest wird an
// den Laden ueberwiesen, reicht das Online-Geld nicht, bleibt ein offener Betrag. Grundgebuehr und Domain fallen
// monatlich an und stehen nur im Monatsbericht. Die Stripe-Gebuehr ist dieselbe Pauschale, die der Checkout je
// Online-Zahlung einbehaelt (1,5 % + 0,25 €; am 01.11. fuer Dream Oktober in Stripe nachgeprueft, centgenau).
// Die Rechnung selbst steht in stripe-direkt.js (mit Tests): fuer alle Bestellungen ausser
// Direct Charges unveraendert, Direct-Bestellungen getrennt in a.nDirekt, a.umsatzDirekt,
// a.stripeGebDirekt (nur echte, gespeicherte Werte), a.nStripeGebUnbekannt und a.svcDirekt.
//
// PayPal (19.11.2026): eigene Gruppe "PayPal (Ihr PayPal-Konto)", nie unter Bar / EC-Karte.
// Nur die Aufteilung von nLaden/umsatzLaden aendert sich (a.nPaypal, a.umsatzPaypal); alle
// Summen - Gesamtumsatz, Servicegebuehr, Gebuehren FlueVate, Ueberweisung, offener Betrag,
// "Ihnen bleiben" - rechnet stripe-direkt.js unveraendert. Ohne PayPal-Bestellung ist das
// Ergebnis dasselbe Objekt wie bisher (test/paypal-bericht.test.js).
// FRAGE AN DEN BETREIBER (offen, deshalb wie Bar umgesetzt): Das PayPal-Geld liegt auf dem
// PayPal-Konto des Ladens, FlueVate behaelt davon nichts ein. Die Servicegebuehr dieser
// Bestellungen zaehlt wie bei Bar in a.svc und wird - vor dem Stichtag STRIPE_DIREKT_AB wie
// danach - vom Stripe-Geld des alten Wegs abgezogen bzw. ist offener Betrag (Einzug). Bei
// Direct-Bestellungen nach dem Stichtag laeuft sie dagegen getrennt per SEPA (a.svcDirekt).
// Soll PayPal-Servicegebuehr spaeter auch dort stehen, ist das hier zu aendern.
function berichtAbrechnung(orders, mitFixkosten) {
  const a = stripeDirekt.berichtAbrechnung(orders, mitFixkosten, { sv: PDF_SV, grund: PDF_BASE, domain: PDF_DOMAIN });
  const paypal = orders.filter(o => o.payment === 'paypal');
  if (!paypal.length) return a;
  // PayPal aus "Bar / EC-Karte" herausnehmen (dort stand es bisher, payment !== 'stripe')
  const summe = liste => Math.round(liste.reduce((s, o) => s + (o.total || 0), 0) * 100) / 100;
  const laden = orders.filter(o => o.payment !== 'stripe' && o.payment !== 'paypal');
  a.nLaden       = laden.length;
  a.umsatzLaden  = summe(laden);
  a.nPaypal      = paypal.length;
  a.umsatzPaypal = summe(paypal);
  return a;
}
// "41 × 0,99 €", solange jede Bestellung die Standardgebuehr traegt, sonst nur die Anzahl
const svcText = (n, betrag) => Math.abs(betrag - n * PDF_SV) < 0.005 ? `${n} × ${pdfFmt(PDF_SV)}` : `${n} Bestellungen`;

function pdfAbrechnung(doc, a) {
  let zebra = false;
  const zeile = (text, wert, bold = false) => {
    if (bold) doc.rect(PDF_M, doc.y, PDF_W, 20).fill('#e6ecf3');
    pdfTableRow(doc, [[text, PDF_M+8, PDF_W-110, 'left'], [wert, PDF_M+2, PDF_W-4, 'right']], zebra && !bold, bold);
    zebra = !zebra;
  };
  const block = titel => {
    doc.font('Helvetica-Bold').fontSize(8).fillColor('#666').text(titel, PDF_M, doc.y + 8, { width: PDF_W });
    doc.y += 3; zebra = false;
  };
  const minus = n => '– ' + pdfFmt(n); // Helvetica (WinAnsi) hat kein U+2212
  doc.font('Helvetica-Bold').fontSize(10).fillColor('#1a1a2e').text('ABRECHNUNG', PDF_M, doc.y);
  block('UMSATZ');
  zeile(`Bar / EC-Karte  (${a.nLaden} Bestellungen)`, pdfFmt(a.umsatzLaden));
  if (a.nOnline) zeile(`Online über Stripe  (${a.nOnline} Bestellungen)`, pdfFmt(a.umsatzOnline));
  if (a.nDirekt) zeile(`Online auf Ihrem Stripe-Konto  (${a.nDirekt} Bestellungen)`, pdfFmt(a.umsatzDirekt));
  if (a.nPaypal) zeile(`PayPal (Ihr PayPal-Konto)  (${a.nPaypal} Bestellungen)`, pdfFmt(a.umsatzPaypal));
  zeile('Gesamtumsatz', pdfFmt(a.brutto), true);
  block('GEBÜHREN FLUEVATE');
  if (a.grund)  zeile('Grundgebühr (monatlich)', pdfFmt(a.grund));
  if (a.domain) zeile('Domain (monatlich)', pdfFmt(a.domain));
  zeile(`Servicegebühr  (${svcText(a.n, a.svc)})`, pdfFmt(a.svc));
  zeile('Gebühren FlueVate gesamt', pdfFmt(a.fluevate), true);
  block('AUSZAHLUNG ÜBER STRIPE');
  zeile(`Online-Umsatz  (${a.nOnline} Bestellungen)`, pdfFmt(a.umsatzOnline));
  if (a.nOnline) zeile('Stripe-Gebühr  (1,5 % + 0,25 € je Zahlung)', minus(a.stripeGeb));
  zeile('Gebühren FlueVate', minus(a.fluevate));
  zeile('Überweisung an Sie', pdfFmt(a.ueberweisung), true);
  if (a.offen) zeile('Offener Betrag  (wird eingezogen oder ist an FlueVate zu überweisen)', pdfFmt(a.offen), true);
  if (a.nDirekt) {
    // Direct Charges: das Geld liegt schon beim Laden, FlueVate behaelt nichts ein
    if (doc.y > PDF_FT - 190) { doc.addPage(); doc.y = PDF_M; }
    block('IHR EIGENES STRIPE-KONTO');
    zeile(`Online-Umsatz  (${a.nDirekt} Bestellungen)`, pdfFmt(a.umsatzDirekt));
    zeile(stripeGebDirektText(a), a.nStripeGebUnbekannt === a.nDirekt ? 'noch nicht bekannt' : minus(a.stripeGebDirekt));
    zeile('Verbleibt auf Ihrem Stripe-Konto', pdfFmt(a.verbleibtDirekt), true);
    zeile(`Servicegebühr FlueVate  (${svcText(a.nDirekt, a.svcDirekt)})`, pdfFmt(a.svcDirekt), true);
    doc.font('Helvetica').fontSize(7.5).fillColor('#666').text(direktHinweis(a), PDF_M+8, doc.y + 4, { width: PDF_W-16 });
    doc.y += 2;
  }
  block('BAR / EC-KARTE – LIEGT IN IHRER KASSE');
  zeile(`${a.nLaden} Bestellungen`, pdfFmt(a.umsatzLaden), true);
  if (a.nPaypal) {
    block('PAYPAL (IHR PAYPAL-KONTO) – LIEGT AUF IHREM PAYPAL-KONTO');
    zeile(`${a.nPaypal} Bestellungen  (PayPal-Gebühren nicht enthalten)`, pdfFmt(a.umsatzPaypal), true);
  }
  doc.y += 8;
  const ay = doc.y;
  doc.rect(PDF_M, ay, PDF_W, 28).fill('#e8f5e9');
  doc.font('Helvetica-Bold').fontSize(12).fillColor('#2e7d32').text('Ihnen bleiben nach allen Gebühren', PDF_M+10, ay+8, { width: PDF_W*0.65 });
  doc.font('Helvetica-Bold').fontSize(13).fillColor('#2e7d32').text(pdfFmt(a.bleibt), PDF_M+2, ay+8, { width: PDF_W-4, align: 'right' });
  doc.y = ay + 28 + 3;
  doc.font('Helvetica').fontSize(7.5).fillColor('#888')
    .text((a.offen ? `Kasse ${pdfFmt(a.umsatzLaden)} – offener Betrag ${pdfFmt(a.offen)}` : `Überweisung ${pdfFmt(a.ueberweisung)} + Kasse ${pdfFmt(a.umsatzLaden)}`)
      + (a.nDirekt ? ` + Stripe-Konto ${pdfFmt(a.verbleibtDirekt)} – Servicegebühr per Lastschrift ${pdfFmt(a.svcDirekt)}` : '')
      + (a.nPaypal ? ` + PayPal ${pdfFmt(a.umsatzPaypal)} (vor PayPal-Gebühren)` : ''), PDF_M+10, doc.y, { width: PDF_W-20 });
  doc.y += 14;
}

// Texte fuer Direct-Bestellungen (nur wenn a.nDirekt > 0), gleich in PDF und Mail
function stripeGebDirektText(a) {
  const bekannt = a.nDirekt - a.nStripeGebUnbekannt;
  return a.nStripeGebUnbekannt && bekannt
    ? `Stripe-Gebühren  (bekannt für ${bekannt} von ${a.nDirekt} Zahlungen)`
    : 'Stripe-Gebühren  (zieht Stripe dort selbst ab)';
}
function direktHinweis(a) {
  const k = a.nStripeGebUnbekannt;
  return 'Diese Zahlungen gehen vollständig auf Ihr eigenes Stripe-Konto. Stripe zieht seine Gebühren dort selbst ab. '
    + 'FlueVate behält davon nichts ein. Die Servicegebühr für diese Bestellungen wird per Rechnung und SEPA-Lastschrift eingezogen.'
    + (k ? ` Bei ${k === 1 ? 'einer Zahlung' : k + ' Zahlungen'} ist die Stripe-Gebühr noch nicht bekannt. Sie fehlt in den Summen.` : '');
}

// Dieselben Zahlen fuer die Mail an Inhaber (Tabellenzeilen) und an Abed (Fliesstext)
function abrechnungMailZeilen(a) {
  const eur = n => n.toFixed(2).replace('.', ',') + ' €';
  const td = 'style="padding:8px"', tdr = 'style="padding:8px;text-align:right"';
  const teile = [a.grund && 'Grundgebühr', a.domain && 'Domain', `Servicegebühr ${a.n} Bestellungen`].filter(Boolean).join(', ');
  return `<tr><td ${td}>Gesamtumsatz (Brutto)</td><td ${tdr}>${eur(a.brutto)}</td></tr>`
    + `<tr style="background:#f5f5f5"><td ${td}>Gebühren FlueVate (${teile})</td><td ${tdr}>${eur(a.fluevate)}</td></tr>`
    + (a.nOnline ? `<tr><td ${td}>Stripe-Gebühr (${a.nOnline} Online-Zahlungen)</td><td ${tdr}>${eur(a.stripeGeb)}</td></tr>` : '')
    + `<tr style="background:#f5f5f5"><td ${td}><b>Überweisung an Sie über Stripe</b> (Online-Umsatz abzüglich Gebühren)</td><td ${tdr}><b>${eur(a.ueberweisung)}</b></td></tr>`
    + (a.offen ? `<tr><td ${td}><b>Offener Betrag</b> (wird eingezogen oder ist an FlueVate zu überweisen)</td><td ${tdr}><b>${eur(a.offen)}</b></td></tr>` : '')
    + (a.nDirekt
      ? `<tr><td ${td}><b>Online-Umsatz auf Ihrem eigenen Stripe-Konto</b> (${a.nDirekt} Bestellungen)</td><td ${tdr}><b>${eur(a.umsatzDirekt)}</b></td></tr>`
      + `<tr style="background:#f5f5f5"><td ${td}>${stripeGebDirektText(a).replace('  (', ' (')}</td><td ${tdr}>${a.nStripeGebUnbekannt === a.nDirekt ? 'noch nicht bekannt' : eur(a.stripeGebDirekt)}</td></tr>`
      + `<tr><td ${td}>Servicegebühr FlueVate für diese Bestellungen</td><td ${tdr}>${eur(a.svcDirekt)}</td></tr>`
      + `<tr><td colspan="2" style="padding:0 8px 8px;font-size:12px;color:#666">${direktHinweis(a)}</td></tr>`
      : '')
    + `<tr><td ${td}>Bar / EC-Karte in Ihrer Kasse</td><td ${tdr}>${eur(a.umsatzLaden)}</td></tr>`
    + (a.nPaypal ? `<tr><td ${td}>PayPal (Ihr PayPal-Konto, ${a.nPaypal} Bestellungen, PayPal-Gebühren nicht enthalten)</td><td ${tdr}>${eur(a.umsatzPaypal)}</td></tr>` : '')
    + `<tr style="background:#e8f5e9"><td style="padding:10px;font-weight:bold;color:#2e7d32;font-size:15px">Ihnen bleiben nach allen Gebühren</td><td style="padding:10px;text-align:right;font-weight:bold;color:#2e7d32;font-size:15px">${eur(a.bleibt)}</td></tr>`;
}
function abrechnungOwnerText(a) {
  const eur = n => n.toFixed(2).replace('.', ',') + ' €';
  const teile = [a.grund && `Grundgebühr ${eur(a.grund)}`, a.domain && `Domain ${eur(a.domain)}`,
    `Servicegebühr ${eur(a.svc)} (${a.n} Bestellungen)`].filter(Boolean).join(', ');
  return `<b>Gebühren FlueVate:</b> ${eur(a.fluevate)} (${teile})`
    + (a.nOnline ? `<br><b>Stripe-Gebühr:</b> ${eur(a.stripeGeb)} (${a.nOnline} Online-Zahlungen)` : '')
    + `<br><b>Überweisung an den Laden:</b> ${eur(a.ueberweisung)}`
    + (a.offen ? `<br><b>Offener Betrag (einziehen):</b> ${eur(a.offen)}` : '')
    + (a.nDirekt ? `<br><b>Eigenes Stripe-Konto des Ladens:</b> ${eur(a.umsatzDirekt)} (${a.nDirekt} Zahlungen), `
      + `Stripe-Gebühren ${eur(a.stripeGebDirekt)}${a.nStripeGebUnbekannt ? `, bei ${a.nStripeGebUnbekannt} noch unbekannt` : ''}`
      + `<br><b>Servicegebühr per SEPA einziehen:</b> ${eur(a.svcDirekt)} (${a.nDirekt} Bestellungen)` : '')
    + (a.nPaypal ? `<br><b>PayPal (Ihr PayPal-Konto):</b> ${eur(a.umsatzPaypal)} (${a.nPaypal} Bestellungen, liegt beim Laden)` : '');
}

function pdfBarRechnung(doc, barOrders, barStats, zeitraum, mitDirekt = false) {
  if (!barOrders.length) return;
  doc.addPage(); doc.y = PDF_M;
  doc.rect(0, 0, PDF_PW, 50).fill('#1a1a2e');
  doc.font('Helvetica-Bold').fontSize(16).fillColor('#fff').text('Bar-Zahlungen – Übersicht', PDF_M, 14);
  doc.font('Helvetica').fontSize(9).fillColor('rgba(255,255,255,0.7)').text(`FlueVate Online-Bestellsystem  ·  ${zeitraum}`, PDF_M, 33);
  doc.y = 62;
  const addrY = doc.y;
  doc.font('Helvetica-Bold').fontSize(9).fillColor('#1a1a2e').text('Anbieter:', PDF_M, addrY);
  doc.font('Helvetica').fontSize(9).fillColor('#444').text('Abed Rachman Falah · FlueVate', PDF_M, addrY+12).text('Zur Goldbrede 30, 59269 Beckum', PDF_M, addrY+22);
  doc.font('Helvetica-Bold').fontSize(9).fillColor('#1a1a2e').text('Restaurant:', PDF_M+270, addrY);
  doc.font('Helvetica').fontSize(9).fillColor('#444').text('Pizzeria Amoura', PDF_M+270, addrY+12).text('Oststraße 48, 59269 Beckum', PDF_M+270, addrY+22);
  doc.y = addrY + 38;
  doc.font('Helvetica').fontSize(8.5).fillColor('#888').text(`Zeitraum: ${zeitraum}`, PDF_M, doc.y);
  doc.y += 12;
  const hy = doc.y;
  doc.rect(PDF_M, hy, PDF_W, 16).fill('#fef9e7');
  // Bei Direct Charges behaelt der Checkout nichts mehr ein, der alte Satz waere dann falsch
  doc.font('Helvetica').fontSize(7.5).fillColor('#7a5c00').text(mitDirekt
    ? 'Interne Übersicht, keine Rechnung. Nur Barzahlungen.'
    : 'Interne Übersicht – keine Rechnung. Nur Barzahlungen; Stripe-Gebühren wurden bereits beim Checkout einbehalten.', PDF_M+6, hy+4, { width:PDF_W-12 });
  doc.y = hy + 16 + 6;
  doc.moveTo(PDF_M, doc.y).lineTo(PDF_M+PDF_W, doc.y).strokeColor('#333').lineWidth(1).stroke(); doc.y += 4;
  const th = doc.y;
  doc.rect(PDF_M, th, PDF_W, 16).fill('#1a1a2e');
  [['#', PDF_M+2, 34, 'left'], ['Datum', PDF_M+38, 40, 'left'], ['Art', PDF_M+80, 170, 'left'],
   ['Umsatz', PDF_M+252, 64, 'right'], ['Servicegebühr', PDF_M+318, 118, 'right'], ['Gesamt', PDF_M+2, PDF_W-4, 'right']
  ].forEach(([h, x, w, a]) => doc.font('Helvetica-Bold').fontSize(7.5).fillColor('#fff').text(h, x, th+4, { width:w, align:a }));
  doc.y = th + 16;
  barOrders.forEach((o, i) => {
    if (doc.y > PDF_FT - 20) { doc.addPage(); doc.y = PDF_M; }
    const sf   = o.serviceFee || PDF_SV;
    const date = new Date(o.createdAt).toLocaleDateString('de-DE', { day:'2-digit', month:'2-digit' }); // liefert schon "13.10."
    const art  = o.mode === 'lieferung' ? 'Lieferung' : 'Abholung';
    const ry = doc.y;
    if (i % 2 === 0) doc.rect(PDF_M, ry, PDF_W, 16).fill('#f8f9fc');
    doc.font('Helvetica').fontSize(8.5).fillColor('#222')
      .text(`${o.orderNum}`, PDF_M+2,  ry+4, { width:34 })
      .text(date,            PDF_M+38, ry+4, { width:40 })
      .text(art,             PDF_M+80, ry+4, { width:168 })
      .text(pdfFmt(o.total), PDF_M+252, ry+4, { width:64,  align:'right' })
      .text(pdfFmt(sf),      PDF_M+318, ry+4, { width:118, align:'right' });
    doc.font('Helvetica-Bold').fontSize(8.5).fillColor('#1a1a2e').text(pdfFmt(sf), PDF_M+2, ry+4, { width:PDF_W-4, align:'right' });
    doc.y = ry + 16;
  });
  // Summenblock (Linie, Servicegebuehren, Summe, Hinweis, ca. 80 pt) zusammenhalten
  if (doc.y > PDF_FT - 80) { doc.addPage(); doc.y = PDF_M; }
  doc.moveTo(PDF_M, doc.y).lineTo(PDF_M+PDF_W, doc.y).strokeColor('#333').lineWidth(1).stroke(); doc.y += 4;
  const s1y = doc.y;
  doc.rect(PDF_M, s1y, PDF_W, 18).fill('#f0f4f8');
  doc.font('Helvetica').fontSize(9).fillColor('#333').text('Servicegebühren', PDF_M+8, s1y+5).text(`${barOrders.length} × ${pdfFmt(PDF_SV)}`, PDF_M+200, s1y+5, { width:140, align:'right' });
  doc.font('Helvetica-Bold').fontSize(9).fillColor('#222').text(pdfFmt(barStats.barSvc), PDF_M+2, s1y+5, { width:PDF_W-4, align:'right' });
  doc.y = s1y + 18 + 4;
  const gy = doc.y;
  doc.rect(PDF_M, gy, PDF_W, 30).fill('#1a1a2e');
  doc.font('Helvetica-Bold').fontSize(11).fillColor('#fff').text('Summe Servicegebühren (Bar)', PDF_M+10, gy+9, { width:PDF_W*0.6 });
  doc.font('Helvetica-Bold').fontSize(13).fillColor('#ffd700').text(pdfFmt(barStats.barBetrag), PDF_M+2, gy+8, { width:PDF_W-4, align:'right' });
  doc.y = gy + 30 + 8;
}

// TAGESBERICHT (täglich um 22:00 Uhr)
cron.schedule('0 22 * * *', async () => {
  try {
    const now   = new Date();
    const start = new Date(now); start.setHours(0,0,0,0);
    const end   = new Date(now); end.setHours(23,59,59,999);
    const label = now.toLocaleDateString('de-DE', { weekday:'long', day:'2-digit', month:'2-digit', year:'numeric' });

    const orders = await Order.find({
      createdAt: { $gte: start, $lte: end },
      status: { $nin: ['cancelled','awaiting_payment'] }
    }).sort({ orderNum: 1 });

    if (orders.length === 0) {
      console.log('[Tagesbericht] Keine Bestellungen heute – kein PDF versendet.');
      return;
    }

    const total       = orders.reduce((s,o) => s + (o.total||0), 0);
    const totalBar    = orders.filter(o=>o.payment==='bar').reduce((s,o)=>s+(o.total||0),0);
    const totalStripe = orders.filter(o=>o.payment==='stripe').reduce((s,o)=>s+(o.total||0),0);
    const totalPayPal = orders.filter(o=>o.payment==='paypal').reduce((s,o)=>s+(o.total||0),0);
    const nLief       = orders.filter(o=>o.mode==='lieferung').length;
    const nAbh        = orders.filter(o=>o.mode==='abholung').length;

    const tagespdf = await generatePdf(doc => {
      const W = 495;
      const fmt = n => n.toFixed(2).replace('.',',')+' €';

      // Header
      doc.rect(0,0,595,70).fill('#8b1d1d');
      doc.fontSize(22).font('Helvetica-Bold').fillColor('#fff').text('Tagesbericht', 50, 16);
      doc.fontSize(10).font('Helvetica').fillColor('rgba(255,255,255,0.8)')
        .text(`Pizzeria Amoura  ·  ${label}`, 50, 44);

      doc.moveDown(3.5);

      // Zusammenfassung
      const sumRows = [
        ['Bestellungen gesamt', `${orders.length}`, false],
        ['davon Lieferung', `${nLief}`, true],
        ['davon Abholung', `${nAbh}`, false],
        ['Umsatz Barzahlung', fmt(totalBar), true],
        ['Umsatz Kreditkarte (Stripe)', fmt(totalStripe), false],
        ['Umsatz PayPal', fmt(totalPayPal), true],
      ];
      sumRows.forEach(([label, val, shade]) => {
        const y = doc.y;
        if (shade) doc.rect(50,y,W,26).fill('#f5f5f5');
        doc.font('Helvetica').fontSize(11).fillColor('#222').text(label, 58, y+7);
        doc.text(val, 50, y+7, { width: W-8, align:'right' });
        doc.y = y+26;
      });

      // Gesamtumsatz
      const ty = doc.y;
      doc.rect(50,ty,W,36).fill('#8b1d1d');
      doc.font('Helvetica-Bold').fontSize(14).fillColor('#fff')
        .text('GESAMTUMSATZ', 58, ty+11);
      doc.text(fmt(total), 50, ty+11, { width:W-8, align:'right' });
      doc.y = ty+50;

      doc.moveDown(1);

      // Bestelldetails
      doc.font('Helvetica-Bold').fontSize(13).fillColor('#8b1d1d').text('Alle Bestellungen');
      doc.moveDown(0.4);

      orders.forEach((o, i) => {
        if (doc.y > 730) doc.addPage();
        const rowY = doc.y;
        const shade = i % 2 === 0;
        if (shade) doc.rect(50,rowY,W,0).fill('#f9f9f9');

        const kunde    = `${o.customer?.first||''} ${o.customer?.last||''}`.trim() || '–';
        const telefon  = o.customer?.phone || '–';
        const email    = o.customer?.email || '–';
        const adresse  = o.mode==='lieferung'
          ? `${o.customer?.street||''} ${o.customer?.house||''}, ${o.customer?.city||''}`.trim()
          : 'Abholung';
        const zahlung  = o.payment==='stripe'?'Kreditkarte':o.payment==='paypal'?'PayPal':o.payment==='karte'?'EC-Karte':'Bar';
        const bezahlt  = o.paymentStatus==='paid'?'✓ Bezahlt':'✗ Offen';
        const items    = (o.items||[]).map(it=>{
          const extras = (it.extraDetails||[]).map(e=>e.name).filter(Boolean).join(', ');
          return `${it.qty}× ${cleanName(it.name)}${extras?' ['+extras+']':''}${it.note?' ('+it.note+')':''}`;
        }).join(', ');

        // Trennlinie
        doc.rect(50, rowY, W, 0.5).fill('#e0e0e0');

        doc.font('Helvetica-Bold').fontSize(10).fillColor('#8b1d1d')
          .text(`#${o.orderNum}  ${new Date(o.createdAt).toLocaleTimeString('de-DE',{hour:'2-digit',minute:'2-digit'})}  ${o.mode==='lieferung'?'LIEFERUNG':'ABHOLUNG'}`, 50, rowY+6, { width: W/2 });
        doc.font('Helvetica-Bold').fontSize(10).fillColor('#222')
          .text(fmt(o.total||0), 50, rowY+6, { width:W, align:'right' });

        doc.font('Helvetica').fontSize(9).fillColor('#333')
          .text(`Kunde: ${kunde}  |  Tel: ${telefon}  |  ${email}`, 50, rowY+20, { width: W });
        doc.text(`Adresse: ${adresse}  |  Zahlung: ${zahlung}  |  ${bezahlt}`, 50, rowY+32, { width: W });
        doc.text(`Artikel: ${items}`, 50, rowY+44, { width: W });

        doc.y = rowY + 60;
      });

      // Footer
      doc.fontSize(8).fillColor('#aaa')
        .text(`Pizzeria Amoura  ·  Tagesbericht ${label}  ·  Erstellt: ${now.toLocaleTimeString('de-DE')}`, 50, 790, { width: W, align:'center' });
    });

    if (process.env.RESTAURANT_EMAIL) {
      await getResend()?.emails.send({
        from: process.env.EMAIL_FROM || 'system@pizzeria-amoura.de',
        to: process.env.RESTAURANT_EMAIL,
        subject: `📋 Tagesbericht ${label} · Pizzeria Amoura`,
        html: `<div style="font-family:Arial,sans-serif;max-width:560px;margin:0 auto;color:#222">
          <div style="background:#8b1d1d;padding:22px 28px;color:#fff">
            <h2 style="margin:0;font-size:20px">Tagesbericht</h2>
            <p style="margin:4px 0 0;opacity:.8;font-size:13px">${label}</p>
          </div>
          <div style="padding:24px 28px">
            <table style="width:100%;border-collapse:collapse;font-size:13px">
              <tr style="background:#f5f5f5"><td style="padding:8px">Bestellungen gesamt</td><td style="padding:8px;text-align:right"><b>${orders.length}</b></td></tr>
              <tr><td style="padding:8px">davon Lieferung</td><td style="padding:8px;text-align:right">${nLief}</td></tr>
              <tr style="background:#f5f5f5"><td style="padding:8px">davon Abholung</td><td style="padding:8px;text-align:right">${nAbh}</td></tr>
              <tr><td style="padding:8px">Umsatz Barzahlung</td><td style="padding:8px;text-align:right">${totalBar.toFixed(2).replace('.',',')} €</td></tr>
              <tr style="background:#f5f5f5"><td style="padding:8px">Umsatz Kreditkarte (Stripe)</td><td style="padding:8px;text-align:right">${totalStripe.toFixed(2).replace('.',',')} €</td></tr>
              <tr><td style="padding:8px">Umsatz PayPal</td><td style="padding:8px;text-align:right">${totalPayPal.toFixed(2).replace('.',',')} €</td></tr>
              <tr style="background:#8b1d1d"><td style="padding:10px;font-weight:bold;color:#fff;font-size:15px">Gesamtumsatz</td><td style="padding:10px;text-align:right;font-weight:bold;color:#fff;font-size:15px">${total.toFixed(2).replace('.',',')} €</td></tr>
            </table>
            <p style="font-size:12px;color:#888;margin-top:12px">Die vollständige Bestellliste mit Kundendaten finden Sie im beigefügten PDF.</p>
          </div>
        </div>`,
        attachments: [{ filename: `Tagesbericht_${now.toISOString().slice(0,10)}.pdf`, content: tagespdf.toString('base64') }]
      });
    }
    console.log(`📋 Tagesbericht versendet: ${orders.length} Bestellungen, ${total.toFixed(2)} €`);
  } catch(e) { console.error('Tagesbericht Fehler:', e); }
});

cron.schedule('0 22 * * 0', async () => {
  try {
    const now      = new Date();
    const wStart   = new Date(now); wStart.setDate(now.getDate()-6); wStart.setHours(0,0,0,0);
    const wEnd     = new Date(now); wEnd.setHours(23,59,59,999);
    const kw       = getWeekNum(now);
    const datum    = now.toLocaleDateString('de-DE', { day:'2-digit', month:'2-digit', year:'numeric' });
    const vonBis   = `${wStart.toLocaleDateString('de-DE')} – ${datum}`;

    const orders = await Order.find({
      status: { $in: ['confirmed','preparing','ready','delivered'] },
      createdAt: { $gte: wStart, $lte: wEnd }
    });

    const brutto     = orders.reduce((s,o) => s+(o.total||0), 0);
    const svcFees    = orders.reduce((s,o) => s+(o.serviceFee||PDF_SV), 0);
    const auszahlung = brutto - svcFees;
    const barOrders  = orders.filter(o => o.payment === 'bar');
    const barSvc     = barOrders.reduce((s,o) => s+(o.serviceFee||PDF_SV), 0);
    const barNetto   = barOrders.reduce((s,o) => s+(o.total||0), 0) - barSvc;
    const barBetrag  = barSvc;
    const a = berichtAbrechnung(orders, false);

    // ── PDF: Wochenbericht Pizzeria Amoura ────────────────────────
    // Hinweis: Die Gebühren-Rechnung wird separat über Lexware gestellt – hier kein Rechnungs-PDF.
    const berichtPdf = await generatePdf(doc => {
      pdfColorBox(doc, `Wochenbericht KW ${kw} / ${now.getFullYear()}`, `Pizzeria Amoura  ·  ${vonBis}`, '#8b1d1d');
      pdfKacheln(doc, [
        ['Bestellungen gesamt', `${orders.length}`,                                                   '#1a1a2e'],
        ['Davon Bar',           `${barOrders.length}`,                                                '#2c5282'],
        ['Davon Online',        `${orders.filter(o=>['stripe','paypal'].includes(o.payment)).length}`,'#276749'],
        ['Brutto-Umsatz',       pdfFmt(brutto),                                                       '#744210'],
      ]);
      doc.moveDown(0.4);
      pdfHr(doc);
      pdfAbrechnung(doc, berichtAbrechnung(orders, false));
      doc.y += 6;
      pdfHr(doc, '#bbb');
      doc.font('Helvetica-Bold').fontSize(10).fillColor('#1a1a2e').text('BESTELLLISTE', PDF_M, doc.y);
      doc.y += 12;
      pdfKundenliste(doc, orders);
      if (barOrders.length > 0) {
        pdfBarRechnung(doc, barOrders, { barSvc, barNetto, barBetrag }, vonBis, orders.some(stripeDirekt.istDirektBestellung));
      }
      // y=820 liegt unter dem Textbereich (791,9) - Rand kurz auf 0, sonst haengt pdfkit eine leere Seite an
      const _mb = doc.page.margins.bottom; doc.page.margins.bottom = 0;
      doc.font('Helvetica').fontSize(7).fillColor('#bbb')
        .text(`FlueVate · Abed Rachman Falah · Zur Goldbrede 30 · 59269 Beckum  ·  Wochenbericht KW ${kw} / ${now.getFullYear()}`, PDF_M, doc.page.height - 28, { width: PDF_W, align: 'center', lineBreak: false });
      doc.page.margins.bottom = _mb;
    });

    // ── E-Mail 1: Restaurant bekommt Wochenbericht als PDF-Anhang ────────
    if (process.env.RESTAURANT_EMAIL) {
      await getResend()?.emails.send({
        from: process.env.EMAIL_FROM || 'system@pizzeria-amoura.de',
        to: process.env.RESTAURANT_EMAIL,
        subject: `📊 Wochenbericht KW ${kw} / ${now.getFullYear()} · Pizzeria Amoura`,
        html: `<div style="font-family:Arial,sans-serif;max-width:580px;margin:0 auto;color:#222">
  <div style="background:#8b1d1d;padding:24px 28px;color:#fff">
    <h2 style="margin:0;font-size:20px">Wochenbericht KW ${kw} / ${now.getFullYear()}</h2>
    <p style="margin:4px 0 0;opacity:.8;font-size:13px">${vonBis}</p>
  </div>
  <div style="padding:24px 28px">
    <table style="width:100%;border-collapse:collapse;font-size:13px">
      <tr style="background:#f5f5f5"><td style="padding:8px">Bestellungen gesamt</td><td style="padding:8px;text-align:right"><b>${orders.length}</b></td></tr>
      ${abrechnungMailZeilen(a)}
    </table>
    <p style="font-size:11px;color:#aaa;margin-top:8px">Anbei der Wochenbericht mit Bestellliste${barOrders.length > 0 ? ' und Bar-Rechnung' : ''}.</p>
  </div>
</div>`,
        attachments: [{ filename: `KW${kw}_${now.getFullYear()}_Amoura_Wochenbericht.pdf`, content: berichtPdf.toString('base64') }],
      });
    }

    // ── E-Mail 2: Owner bekommt den Wochenbericht als Anhang ──────
    if (process.env.OWNER_EMAIL) {
      await getResend()?.emails.send({
        from: process.env.EMAIL_FROM || 'system@pizzeria-amoura.de',
        to: process.env.OWNER_EMAIL,
        subject: `📊 Wochenbericht KW ${kw} · Pizzeria Amoura`,
        html: `<p style="font-family:Arial,sans-serif;color:#555">Anbei der Wochenbericht KW ${kw} / ${now.getFullYear()} für Pizzeria Amoura.</p>
               <p style="font-family:Arial,sans-serif;color:#555"><b>Zeitraum:</b> ${vonBis}<br><b>Servicegebühren:</b> ${svcFees.toFixed(2).replace('.',',')} €</p>`,
        attachments: [
          { filename: `KW${kw}_${now.getFullYear()}_Amoura_Wochenbericht.pdf`, content: berichtPdf.toString('base64') },
        ],
      });
    }

    console.log(`📊 Wochenbericht KW ${kw} versendet`);
  } catch(e) { console.error('Wochenbericht Fehler:', e); }
});

function getWeekNum(d) {
  const dt = new Date(d); dt.setHours(0,0,0,0);
  dt.setDate(dt.getDate()+3-(dt.getDay()+6)%7);
  const w1 = new Date(dt.getFullYear(),0,4);
  return 1+Math.round(((dt-w1)/86400000-3+(w1.getDay()+6)%7)/7);
}

// Baut den kompletten Monatsbericht. Einzige Quelle fuer das Layout -
// Cron und manueller Endpunkt rufen beide hier rein.
function buildMonatsberichtPdf(doc, d) {
  const { monat, vonBis, orders, brutto, svcFees, auszahlung,
          barOrdersM, barSvcM, barNettoM, barBetragM, weekRows, stornos = [] } = d;

  pdfColorBox(doc, `Monatsbericht ${monat}`, `Pizzeria Amoura  ·  ${vonBis}`, '#8b1d1d');
  pdfKacheln(doc, [
    ['Bestellungen gesamt', `${orders.length}`,                              '#1a1a2e'],
    ['Davon Bar',           `${barOrdersM.length}`,                          '#2c5282'],
    ['Davon Online',        `${orders.filter(o=>['stripe','paypal'].includes(o.payment)).length}`,'#276749'],
    ['Brutto-Umsatz',       pdfFmt(brutto),                                  '#744210'],
  ]);
  doc.moveDown(0.4);
  pdfHr(doc);
  pdfAbrechnung(doc, berichtAbrechnung(orders, true));
  doc.y += 6;
  if (doc.y > PDF_FT - (weekRows.length * 20 + 40)) { doc.addPage(); doc.y = PDF_M; }
  pdfHr(doc, '#bbb');
  doc.font('Helvetica-Bold').fontSize(10).fillColor('#1a1a2e').text('WOCHENÜBERSICHT', PDF_M, doc.y);
  doc.y += 14;
  // Spalte 1 endet bei PDF_M+8+70 = 128, Spalte 2 startet bei PDF_M+90 = 140.
  weekRows.forEach(([kw2, w], i) => {
    pdfTableRow(doc, [
      [`KW ${kw2}`,           PDF_M+8,  70,        'left'],
      [`${w.n} Bestellungen`, PDF_M+90, PDF_W-170, 'left'],
      [pdfFmt(w.brutto),      PDF_M+2,  PDF_W-4,   'right'],
    ], i % 2 === 1);
  });
  doc.y += 8;
  if (doc.y > PDF_FT - 130) { doc.addPage(); doc.y = PDF_M; }
  pdfHr(doc, '#bbb');
  doc.font('Helvetica-Bold').fontSize(10).fillColor('#1a1a2e').text('BESTELLLISTE', PDF_M, doc.y);
  doc.y += 12;
  pdfKundenliste(doc, orders);
  pdfHr(doc, '#bbb');
  pdfStornoliste(doc, stornos);
  if (barOrdersM.length > 0) {
    pdfBarRechnung(doc, barOrdersM, { barSvc: barSvcM, barNetto: barNettoM, barBetrag: barBetragM }, vonBis, orders.some(stripeDirekt.istDirektBestellung));
  }
  // y=820 liegt unter dem Textbereich (791,9) - Rand kurz auf 0, sonst haengt pdfkit eine leere Seite an
  const _mb = doc.page.margins.bottom; doc.page.margins.bottom = 0;
  doc.font('Helvetica').fontSize(7).fillColor('#bbb')
    .text(`FlueVate · Abed Rachman Falah · Zur Goldbrede 30 · 59269 Beckum  ·  Monatsbericht ${monat}`, PDF_M, doc.page.height - 28, { width: PDF_W, align: 'center', lineBreak: false });
  doc.page.margins.bottom = _mb;
}

// MONATSBERICHT (Cron – täglich 22:00, nur am letzten Tag des Monats)
// ═══════════════════════════════════════════════════════════════════
cron.schedule('0 22 * * *', async () => {
  const now = new Date();
  const tomorrow = new Date(now); tomorrow.setDate(now.getDate() + 1);
  if (tomorrow.getDate() !== 1) return; // nur am letzten Tag des Monats

  try {
    const mStart = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0);
    const mEnd   = new Date(now); mEnd.setHours(23,59,59,999);
    const monat  = now.toLocaleDateString('de-DE', { month: 'long', year: 'numeric' });
    const datum  = now.toLocaleDateString('de-DE', { day:'2-digit', month:'2-digit', year:'numeric' });
    const vonBis = `${mStart.toLocaleDateString('de-DE')} – ${datum}`;

    const orders = await Order.find({
      status: { $in: ['confirmed','preparing','ready','delivered'] },
      createdAt: { $gte: mStart, $lte: mEnd }
    });

    const stornos = await Order.find({ status: 'cancelled', createdAt: { $gte: mStart, $lte: mEnd } }).sort({ createdAt: 1 });

    const brutto     = orders.reduce((s,o) => s+(o.total||0), 0);
    const svcFees    = orders.reduce((s,o) => s+(o.serviceFee||PDF_SV), 0);
    const auszahlung = brutto - svcFees;
    const a = berichtAbrechnung(orders, true);
    const barOrdersM = orders.filter(o => o.payment === 'bar');
    const barSvcM    = barOrdersM.reduce((s,o) => s+(o.serviceFee||PDF_SV), 0);
    const barNettoM  = barOrdersM.reduce((s,o) => s+(o.total||0), 0) - barSvcM;
    const barBetragM = barSvcM;

    // ── Wochenübersicht berechnen ─────────────────────────────────
    const weeksMap = {};
    orders.forEach(o => {
      const kw2 = getWeekNum(new Date(o.createdAt));
      if (!weeksMap[kw2]) weeksMap[kw2] = { n: 0, brutto: 0 };
      weeksMap[kw2].n++;
      weeksMap[kw2].brutto += o.total || 0;
    });
    const weekRows = Object.entries(weeksMap).sort((a, b) => +a[0] - +b[0]);

    // ── PDF 1: Monatsbericht (Kennzahlen + Kundenliste + Bar-Rechnung) ─────
    const monatsPdf = await generatePdf(doc => buildMonatsberichtPdf(doc, {
      monat, vonBis, orders, brutto, svcFees, auszahlung,
      barOrdersM, barSvcM, barNettoM, barBetragM, weekRows, stornos,
    }));

    // ── E-Mail: Restaurant + Inhaber ──────────────────────────────────────
    // INHABER_EMAIL bekommt nur den Monatsbericht (INHABER_CC, z.B. Steuerberater, in CC);
    // RESTAURANT_EMAIL bleibt fuer
    // Bestell-Mails und Berichte zustaendig. Je Adresse eine eigene Mail.
    const versandt = [];
    const inhaberCc = (process.env.INHABER_CC || '').split(',').map(a => a.trim()).filter(Boolean);
    for (const [rolle, an, cc] of [['restaurant', process.env.RESTAURANT_EMAIL, []], ['inhaber', process.env.INHABER_EMAIL, inhaberCc]]) {
      if (!an) continue;
      const antwort = await getResend()?.emails.send({
        from: process.env.EMAIL_FROM || 'system@pizzeria-amoura.de',
        to:   an,
        ...(cc.length ? { cc } : {}),
        subject: `📅 Monatsbericht ${monat} · Pizzeria Amoura`,
        html: `<div style="font-family:Arial,sans-serif;max-width:580px;margin:0 auto;color:#222">
  <div style="background:#8b1d1d;padding:24px 28px;color:#fff">
    <h2 style="margin:0;font-size:20px">Monatsbericht ${monat}</h2>
    <p style="margin:4px 0 0;opacity:.8;font-size:13px">${vonBis}</p>
  </div>
  <div style="padding:24px 28px">
    <table style="width:100%;border-collapse:collapse;font-size:13px">
      <tr style="background:#f5f5f5"><td style="padding:8px">Bestellungen gesamt</td><td style="padding:8px;text-align:right"><b>${orders.length}</b></td></tr>
      ${abrechnungMailZeilen(a)}
    </table>
    <p style="font-size:11px;color:#aaa;margin-top:8px">Anbei der Monatsbericht mit Bestellliste${barOrdersM.length > 0 ? ' und Bar-Rechnung' : ''}.</p>
  </div>
</div>`,
        attachments: [{ filename: `${monat.replace(' ','_')}_Amoura_Monatsbericht.pdf`, content: monatsPdf.toString('base64') }],
      });
      if (!antwort || antwort.error) console.error(`Monatsbericht an ${rolle} nicht versendet:`, antwort?.error || 'kein RESEND_API_KEY');
      else versandt.push(rolle + (cc.length ? ` (cc ${cc.length})` : ''));
    }

    // ── E-Mail: Owner ─────────────────────────────────────────────────────
    if (process.env.OWNER_EMAIL) {
      const antwort = await getResend()?.emails.send({
        from: process.env.EMAIL_FROM || 'system@pizzeria-amoura.de',
        to: process.env.OWNER_EMAIL,
        subject: `📅 Monatsbericht ${monat} · Pizzeria Amoura`,
        html: `<p style="font-family:Arial,sans-serif;color:#555">Anbei der Monatsbericht <b>${monat}</b> für Pizzeria Amoura.</p>
               <p style="font-family:Arial,sans-serif;color:#555"><b>Zeitraum:</b> ${vonBis}<br>${abrechnungOwnerText(a)}</p>`,
        attachments: [
          { filename: `${monat.replace(' ','_')}_Amoura_Monatsbericht.pdf`, content: monatsPdf.toString('base64') },
        ],
      });
      if (!antwort || antwort.error) console.error('Monatsbericht an owner nicht versendet:', antwort?.error || 'kein RESEND_API_KEY');
      else versandt.push('owner');
    }
    console.log(`📅 Monatsbericht ${monat} an: ` + (versandt.join(', ') || 'NIEMANDEN'));
  } catch(e) { console.error('Monatsbericht Fehler:', e); }
});

// ── Monatsbericht manuell triggern ───────────────────────────────
// POST /api/admin/send-monthly?month=2026-05  (oder leer = aktueller Monat)
app.post('/api/admin/send-monthly', auth, async (req, res) => {
  try {
    const monthParam = req.query.month; // z.B. "2026-05"
    let refDate;
    if (monthParam) {
      const [y, m] = monthParam.split('-').map(Number);
      refDate = new Date(y, m - 1, 28, 22, 0, 0); // letzter Tag des Monats
    } else {
      refDate = new Date();
    }
    const now    = refDate;
    const mStart = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0);
    const mEnd   = new Date(now.getFullYear(), now.getMonth() + 1, 0, 23, 59, 59, 999);
    const monat  = now.toLocaleDateString('de-DE', { month: 'long', year: 'numeric' });
    const datum  = mEnd.toLocaleDateString('de-DE', { day:'2-digit', month:'2-digit', year:'numeric' });
    const vonBis = `${mStart.toLocaleDateString('de-DE')} – ${datum}`;

    const orders = await Order.find({
      status: { $in: ['confirmed','preparing','ready','delivered'] },
      createdAt: { $gte: mStart, $lte: mEnd }
    });

    const stornos = await Order.find({ status: 'cancelled', createdAt: { $gte: mStart, $lte: mEnd } }).sort({ createdAt: 1 });

    const brutto     = orders.reduce((s,o) => s+(o.total||0), 0);
    const svcFees    = orders.reduce((s,o) => s+(o.serviceFee||PDF_SV), 0);
    const auszahlung = brutto - svcFees;
    const a = berichtAbrechnung(orders, true);
    const barOrdersM = orders.filter(o => o.payment === 'bar');
    const barSvcM    = barOrdersM.reduce((s,o) => s+(o.serviceFee||PDF_SV), 0);
    const barNettoM  = barOrdersM.reduce((s,o) => s+(o.total||0), 0) - barSvcM;
    const barBetragM = barSvcM;
    const weeksMap = {};
    orders.forEach(o => { const kw2=getWeekNum(new Date(o.createdAt)); if(!weeksMap[kw2])weeksMap[kw2]={n:0,brutto:0}; weeksMap[kw2].n++; weeksMap[kw2].brutto+=o.total||0; });
    const weekRows = Object.entries(weeksMap).sort((a,b)=>+a[0]-+b[0]);

    const monatsPdf = await generatePdf(doc => buildMonatsberichtPdf(doc, {
      monat, vonBis, orders, brutto, svcFees, auszahlung,
      barOrdersM, barSvcM, barNettoM, barBetragM, weekRows, stornos,
    }));

    // ?nur=owner oder ?nur=inhaber: Probelauf, ohne das Restaurant anzuschreiben
    const nur = req.query.nur;
    const versandt = [];
    const inhaberCc = (process.env.INHABER_CC || '').split(',').map(a => a.trim()).filter(Boolean);
    for (const [rolle, an, cc] of [['restaurant', process.env.RESTAURANT_EMAIL, []], ['inhaber', process.env.INHABER_EMAIL, inhaberCc]]) {
      if (!an || (nur && nur !== rolle)) continue;
      const antwort = await getResend()?.emails.send({
        from: process.env.EMAIL_FROM || 'system@pizzeria-amoura.de',
        to: an,
        ...(cc.length ? { cc } : {}),
        subject: `📅 Monatsbericht ${monat} · Pizzeria Amoura`,
        html: `<p style="font-family:Arial,sans-serif">Monatsbericht für <b>${monat}</b>.<br>${orders.length} Bestellungen</p><table style="width:100%;max-width:560px;border-collapse:collapse;font-family:Arial,sans-serif;font-size:13px">${abrechnungMailZeilen(a)}</table>`,
        attachments: [{ filename: `${monat.replace(' ','_')}_Amoura_Monatsbericht.pdf`, content: monatsPdf.toString('base64') }],
      });
      if (!antwort || antwort.error) console.error(`Monatsbericht an ${rolle} nicht versendet:`, antwort?.error || 'kein RESEND_API_KEY');
      else versandt.push(rolle + (cc.length ? ` (cc ${cc.length})` : ''));
    }
    if (process.env.OWNER_EMAIL && (!nur || nur === 'owner')) {
      const antwort = await getResend()?.emails.send({
        from: process.env.EMAIL_FROM || 'system@pizzeria-amoura.de',
        to: process.env.OWNER_EMAIL,
        subject: `📅 Monatsbericht ${monat} · Pizzeria Amoura`,
        html: `<p style="font-family:Arial,sans-serif;color:#555">Manuell ausgelöst: Monatsbericht <b>${monat}</b>.<br>${abrechnungOwnerText(a)}</p>`,
        attachments: [
          { filename: `${monat.replace(' ','_')}_Amoura_Monatsbericht.pdf`, content: monatsPdf.toString('base64') },
        ],
      });
      if (!antwort || antwort.error) console.error('Monatsbericht an owner nicht versendet:', antwort?.error || 'kein RESEND_API_KEY');
      else versandt.push('owner');
    }
    console.log(`📅 Monatsbericht ${monat} manuell an: ` + (versandt.join(', ') || 'NIEMANDEN') + ` (${orders.length} Bestellungen)`);
    res.json({
      success: true, monat, orders: orders.length,
      empfaenger: versandt,
      konfig: {
        RESEND_API_KEY:   !!process.env.RESEND_API_KEY,
        RESTAURANT_EMAIL: !!process.env.RESTAURANT_EMAIL,
        INHABER_EMAIL:    !!process.env.INHABER_EMAIL,
        INHABER_CC:       !!process.env.INHABER_CC,
        OWNER_EMAIL:      !!process.env.OWNER_EMAIL,
      },
      warnung: versandt.length ? undefined : 'Es wurde nichts verschickt. Siehe konfig: was auf false steht, fehlt in Coolify.',
      monatsPdfBase64: monatsPdf.toString('base64'),
    });
  } catch(e) {
    console.error('Monatsbericht manuell Fehler:', e);
    res.status(500).json({ message: e.message });
  }
});

// ─── Start ────────────────────────────────────────────────────────
// ═══════════════════════════════════════════════════════════════
// HISTORIE & AUSWERTUNG  (für die Fluevate-Kasse-App)
// ═══════════════════════════════════════════════════════════════
// GET /api/admin/history?from=YYYY-MM-DD&to=YYYY-MM-DD
//
// Liefert Kennzahlen, Tageswerte UND die Bestellungen eines Zeitraums in einer Antwort.
// /api/admin/finance kennt nur "heute" und "diese Woche" – für Monatsumsatz und
// Bestellhistorie reicht das nicht.
//
// Zeitzone: die Tagesgrenzen richten sich nach Europe/Berlin, nicht nach UTC. Sonst
// landen Bestellungen zwischen 22:00 und 24:00 im falschen Tag.
app.get('/api/admin/history', auth, async (req, res) => {
  try {
    const isDate = v => /^\d{4}-\d{2}-\d{2}$/.test(v || '');
    const berlinDay = d => new Date(d).toLocaleDateString('en-CA', { timeZone: 'Europe/Berlin' });

    const from = isDate(req.query.from) ? req.query.from : berlinDay(new Date());
    const to   = isDate(req.query.to)   ? req.query.to   : from;
    if (to < from) return res.status(400).json({ message: 'Zeitraum ist verdreht' });

    // Grosszuegiges UTC-Fenster laden und danach exakt nach Berliner Tagen filtern –
    // das ist auch bei der Sommerzeitumstellung korrekt.
    const padFrom = new Date(from + 'T00:00:00Z'); padFrom.setUTCDate(padFrom.getUTCDate() - 1);
    const padTo   = new Date(to   + 'T23:59:59Z'); padTo.setUTCDate(padTo.getUTCDate() + 1);

    const raw = await Order.find({
      ...FUER_KASSE_PAYPAL,
      status:    { $nin: ['awaiting_payment'] },
      createdAt: { $gte: padFrom, $lte: padTo }
    }).sort({ createdAt: -1 }).limit(3000);

    const all = raw.filter(o => {
      const k = berlinDay(o.createdAt);
      return k >= from && k <= to;
    });

    // Stornierte Bestellungen zaehlen nicht zum Umsatz, aber sehr wohl zur Statistik.
    const valid = all.filter(o => o.status !== 'cancelled');
    const r2  = n => Math.round((n + Number.EPSILON) * 100) / 100;
    const sum = pick => valid.reduce((s, o) => s + (pick(o) || 0), 0);

    const brutto  = sum(o => o.total);
    const svcFees = sum(o => o.serviceFee);

    const byPayment = {};
    const byPaymentRevenue = {};
    valid.forEach(o => {
      const k = o.payment || 'unbekannt';
      byPayment[k] = (byPayment[k] || 0) + 1;
      byPaymentRevenue[k] = r2((byPaymentRevenue[k] || 0) + (o.total || 0));
    });

    const days = {};
    valid.forEach(o => {
      const k = berlinDay(o.createdAt);
      if (!days[k]) days[k] = { date: k, count: 0, brutto: 0 };
      days[k].count  += 1;
      days[k].brutto += (o.total || 0);
    });

    res.json({
      from, to,
      stats: {
        count:        valid.length,
        brutto:       r2(brutto),
        svcFees:      r2(svcFees),
        deliveryFees: r2(sum(o => o.deliveryFee)),
        auszahlung:   r2(brutto - svcFees),
        cancelled:    all.length - valid.length,
        unpaid:       valid.filter(o => o.paymentStatus !== 'paid').length,
        byPayment,
        byPaymentRevenue
      },
      byDay: Object.values(days)
        .sort((a, b) => a.date.localeCompare(b.date))
        .map(d => ({ date: d.date, count: d.count, brutto: r2(d.brutto) })),
      // Begrenzt, damit die Antwort auf einem Kassengeraet handhabbar bleibt.
      orders: all.slice(0, 500)
    });
  } catch (e) {
    console.error('history:', e);
    res.status(500).json({ message: 'Fehler' });
  }
});


app.listen(PORT, () => console.log(`🍕 Pizzeria Amoura Backend · Port ${PORT}`));
