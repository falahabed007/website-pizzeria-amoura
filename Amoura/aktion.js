// ─── Gratis-Regeln der Bestellseite ──────────────────────────────
// Welcher Gratis-Artikel ist wann gültig? Die Bestellseite (index.html)
// legt den Gratis-Artikel ab 25 € Warenwert automatisch in den Warenkorb;
// der Server prüft hier am exakten Namen, ob das erlaubt ist.
//
//  - "Pizzabrötchen mit Käse (GRATIS)": seit 06.10.2026 unbefristet und
//    immer gültig – auch im Dezember, damit eine noch offene alte Seite
//    nicht mit "Ungültiger Gratis-Artikel" abgewiesen wird.
//  - Dezember 2026: ein 1,0L-Getränk nach Wahl (vier Sorten). Gültig vom
//    01.12.2026 00:00 bis 01.01.2027 04:00 Berliner Zeit (vier Stunden
//    Nachlauf für Bestellungen kurz nach Mitternacht). Die Bestellseite
//    zeigt das Getränk nur bis 31.12.2026 24:00.
//
// Die Namen müssen zeichengleich mit index.html sein.
// Bewusst als reine Funktionen in eigener Datei: server.js verbindet sich
// beim Laden mit der Datenbank, diese Datei lässt sich ohne alles testen
// (test/aktion.test.js).

const STAMP_REWARD_NAME  = 'Pizza Margherita (groß) 🎁';
const PROMO_FREE_NAME    = 'Pizzabrötchen mit Käse (GRATIS)';
const DEZEMBER_GETRAENKE = [
  'Coca Cola 1 Liter (GRATIS)',
  'Coca Cola light 1 Liter (GRATIS)',
  'Fanta 1 Liter (GRATIS)',
  'Sprite 1 Liter (GRATIS)',
];

// Mindestbestellwert der Aktion – muss mit addFreePizzaIfNeeded() im Frontend übereinstimmen
const PROMO_MIN_SUBTOTAL = 25;

// Berlin hat im Dezember und Anfang Januar durchgehend Winterzeit (MEZ, +01:00),
// deshalb sind feste Offsets hier exakt – unabhängig von der Zeitzone des Servers.
const DEZEMBER_START = Date.parse('2026-12-01T00:00:00+01:00');
const DEZEMBER_ENDE  = Date.parse('2027-01-01T04:00:00+01:00'); // ausschließlich

/** Ist dieser Gratis-Name (Aktion, nicht Stempelkarte) zum Zeitpunkt gültig? jetzt: Date, ms oder leer */
function aktionsNameGueltig(name, jetzt) {
  if (name === PROMO_FREE_NAME) return true;
  if (DEZEMBER_GETRAENKE.includes(name)) {
    const t = jetzt === undefined ? Date.now() : new Date(jetzt).getTime();
    return t >= DEZEMBER_START && t < DEZEMBER_ENDE;
  }
  return false;
}

// Gratis-Artikel klassifizieren & Basisregeln prüfen (ohne DB).
// Wirft bei ungültiger Gratis-Gabe; sonst { hasStampReward, hasPromo }.
function classifyFreebies(items, paidSubtotal, jetzt) {
  const free = (items || []).filter(i => Number(i.price) === 0 && (Number(i.qty) || 1) >= 1);
  let hasStampReward = false, hasPromo = false;
  for (const f of free) {
    if (f.name === STAMP_REWARD_NAME || f.note === 'Gratis-Prämie (Stempelkarte)') hasStampReward = true;
    else if (aktionsNameGueltig(f.name, jetzt)) hasPromo = true;
    else throw new Error('Ungültiger Gratis-Artikel');
  }
  // Kein Stapeln: höchstens EINE Gratis-Gabe pro Bestellung, Menge 1
  if (free.length > 1 || free.some(f => (Number(f.qty) || 1) > 1)) {
    throw new Error('Nur eine Gratis-Gabe pro Bestellung möglich');
  }
  if (hasPromo && !(paidSubtotal >= PROMO_MIN_SUBTOTAL)) {
    throw new Error(`Aktion nicht erfüllt (mind. ${PROMO_MIN_SUBTOTAL} € Bestellwert während der Aktion)`);
  }
  return { hasStampReward, hasPromo };
}

module.exports = {
  STAMP_REWARD_NAME,
  PROMO_FREE_NAME,
  DEZEMBER_GETRAENKE,
  PROMO_MIN_SUBTOTAL,
  aktionsNameGueltig,
  classifyFreebies,
};
