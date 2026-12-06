// ─── „Beliebt“: Server-Teil (nur Server, wird nicht ausgeliefert) ─────────────
// GET /api/beliebt → { artikel: ["01 Margherita", …] }: die Namen der bis zu 12
// meistbestellten Kartenartikel der letzten 60 Tage, nach Menge sortiert, OHNE Zahlen.
// Gezählt werden echte Web- und Kassen-Bestellungen (ohne storniert, ohne
// awaiting_payment); Getränke, Zusatzartikel, Mittagsmenüs und Gratisartikel nicht.
// Unter 30 gezählten Positionen: leere Liste. Das Ergebnis hält eine Stunde im
// Speicher (nach einem Fehler fünf Minuten, dann leer). Regeln und Namens-Zuordnung:
// beliebt.js.
//
// Amoura hat keine Menue/menu.json: Die Karte steht von Hand in index.html (Überschriften
// <h2 class="category-title" id="…">, Einträge <div class="product-item"> mit <h3>"<Nr> <Name>"</h3>).
// karteAusHtml() liest daraus dieselbe Form wie menu.json ({ kategorien: [{ id, titel, items:
// [{ num, name }] }] }); index.html liegt auf dem Server im selben Ordner wie server.js.
// Die Getränke (Kategorie "getraenke") zählen nicht, ebenso die Gratis-Artikel der Aktion
// („… (GRATIS)“) und die frühere Stempelkarten-Prämie (Name mit 🎁, beliebt.js).
//
// Anschluss in server.js (Marker OPT:BELIEBT), nach Order:
//   require('./beliebt-server')(app, { Order, karteHtmlDatei: path.join(__dirname, 'index.html') });
const fs = require('fs');
const B = require('./beliebt');

const TAGE = 60;
const HALTEN_MS = 60 * 60 * 1000;
const NACH_FEHLER_MS = 5 * 60 * 1000;

function entities(s) {
  return String(s).replace(/&amp;/g, '&').replace(/&nbsp;/g, ' ').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>');
}

/** Karte aus index.html in der Form von menu.json: { kategorien: [{ id, titel, items: [{ num, name }] }] } */
function karteAusHtml(html) {
  const kategorien = [];
  let k = null;
  const muster = /<h2 class="category-title" id="([^"]+)">([^<]*)<\/h2>|<div class="product-item"[^>]*>\s*<div class="product-info">\s*<h3>([^<]*)<\/h3>/g;
  for (const m of String(html).matchAll(muster)) {
    if (m[1]) { k = { id: m[1], titel: entities(m[2]).trim(), items: [] }; kategorien.push(k); continue; }
    if (!k) continue;
    const t = entities(m[3]).trim();
    const n = /^(\d+[a-z]?)\s+(.+)$/i.exec(t);
    k.items.push(n ? { num: n[1], name: n[2].trim() } : { num: '', name: t });
  }
  return { kategorien };
}

function karteLesen({ menuDatei, karteHtmlDatei }) {
  if (karteHtmlDatei) return karteAusHtml(fs.readFileSync(karteHtmlDatei, 'utf8'));
  return JSON.parse(fs.readFileSync(menuDatei, 'utf8'));
}

async function berechnen({ Order, menuDatei, karteHtmlDatei, jetzt = new Date() }) {
  const index = B.kartenIndex(karteLesen({ menuDatei, karteHtmlDatei }));
  const seit = new Date(jetzt.getTime() - TAGE * 24 * 60 * 60 * 1000);
  const bestellungen = await Order.find({ createdAt: { $gte: seit }, status: { $nin: ['cancelled', 'awaiting_payment'] } })
    .select('items.name items.qty').lean();
  return B.zaehlen(bestellungen, index).artikel;
}

module.exports = function beliebtEinbauen(app, { Order, menuDatei, karteHtmlDatei }) {
  let gemerkt = { bis: 0, artikel: [] };
  app.get('/api/beliebt', async (req, res) => {
    const jetzt = Date.now();
    if (jetzt >= gemerkt.bis) {
      try {
        gemerkt = { bis: jetzt + HALTEN_MS, artikel: await berechnen({ Order, menuDatei, karteHtmlDatei }) };
      } catch (e) {
        console.error('Beliebt:', e.message);
        gemerkt = { bis: jetzt + NACH_FEHLER_MS, artikel: [] };
      }
    }
    res.set('Cache-Control', 'public, max-age=600');
    res.json({ artikel: gemerkt.artikel });
  });
};

module.exports.berechnen = berechnen;
module.exports.karteAusHtml = karteAusHtml;
