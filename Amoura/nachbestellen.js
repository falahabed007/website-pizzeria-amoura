// ═══ ERNEUT BESTELLEN: alte Bestellung → Warenkorb ═══
// Das Kundenkonto (account.html) legt bei "Erneut bestellen" die Positionen der
// alten Bestellung in localStorage "reorderItems" (und die Bestellart in
// "reorderMode") und springt auf die Startseite. index.html liest beides einmal,
// löscht es sofort und baut daraus mit dieser Datei die Warenkorb-Positionen.
//
// Regeln:
// - Preise kommen NIE aus der alten Bestellung, sondern aus der Karte, wie sie
//   jetzt auf der Seite steht (die Seite reicht sie als "karte" herein, siehe
//   karteLesen in index.html).
// - Was es nicht mehr gibt, was ausverkauft ist oder sich nicht mehr genauso
//   zusammenstellen lässt (Größe, Extra, Zutat weg), fällt weg und landet in
//   "fehlt", damit die Seite es dem Gast sagen kann.
// - Gleichnamige Artikel (die Getränke "Coca Cola" gibt es als 0,33 L und als
//   1,0 L, im Warenkorb heißen beide nur "Coca Cola"): Der alte Preis dient nur
//   dazu, die Sorte wiederzufinden. Passt er zu keiner oder mehreren, fällt der
//   Artikel weg ("fehlt"), statt geraten zu werden.
// - Gratisgaben fallen still weg: das Aktions-Getränk bzw. die Pizzabrötchen
//   "(GRATIS)" berechnet addFreePizzaIfNeeded() danach selbst neu, und die
//   frühere Stempelkarten-Prämie gibt es nicht mehr.
//
// Reine Funktionen ohne DOM: läuft im Browser (window.Nachbestellen) und unter
// node --test (test/nachbestellen.test.js).
(function (wurzel) {
  'use strict';

  const STEMPEL_ANMERKUNG = 'Gratis-Prämie (Stempelkarte)';
  const DIP = /^(\d{1,2})× (Knoblauch|Kräuter)-Dip$/;

  function rund(x) { return Math.round(x * 100) / 100; }
  function text(x) { return typeof x === 'string' ? x.trim() : ''; }
  function hat(obj, k) { return !!obj && Object.prototype.hasOwnProperty.call(obj, k); }
  function preisOk(p) { return typeof p === 'number' && Number.isFinite(p) && p > 0; }

  function menge(q) {
    const n = Math.floor(Number(q));
    return Number.isFinite(n) && n >= 1 ? Math.min(n, 99) : 1;
  }

  function extrasNamen(pos) {
    return (Array.isArray(pos.extraDetails) ? pos.extraDetails : [])
      .map(e => text(e && e.name)).filter(Boolean);
  }

  // Gratisgabe einer Aktion oder der früheren Stempelkarte
  function istGratis(pos, name) {
    if (/\(GRATIS\)$/.test(name) || name.indexOf('🎁') !== -1) return true;
    if (text(pos.note) === STEMPEL_ANMERKUNG) return true;
    return Number(pos.price) === 0;
  }

  // Schlüssel wie in speiseInWarenkorb: gleicher Name, gleiche Extras, gleiche Anmerkung = eine Zeile
  function schluessel(i) {
    return i.name + '|' + (i.extraDetails || []).map(e => e.name).join(',') + '|' + (i.note || '');
  }

  // Unter gleichnamigen Karteneinträgen den richtigen finden, oder null
  function eintragWaehlen(kandidaten, alterPreis) {
    if (!Array.isArray(kandidaten) || !kandidaten.length) return null;
    if (kandidaten.length === 1) return kandidaten[0];
    const preise = kandidaten.map(k => k.preis);
    if (preise.every(p => p === preise[0])) {
      return kandidaten.find(k => !k.ausverkauft) || kandidaten[0];
    }
    const alt = rund(Number(alterPreis));
    const passend = kandidaten.filter(k => typeof k.preis === 'number' && rund(k.preis) === alt);
    return passend.length === 1 ? passend[0] : null;
  }

  // Dips ("2× Knoblauch-Dip") nach heutigem Dip-Preis, in der Reihenfolge des Popups
  function dipsBepreisen(namen, dipPreis) {
    if (!preisOk(dipPreis)) return null;
    const anzahl = { Knoblauch: 0, 'Kräuter': 0 };
    for (const n of namen) {
      const m = DIP.exec(n);
      if (!m || Number(m[1]) < 1 || anzahl[m[2]]) return null;
      anzahl[m[2]] = Number(m[1]);
    }
    const details = [];
    if (anzahl.Knoblauch) details.push({ name: anzahl.Knoblauch + '× Knoblauch-Dip', price: rund(anzahl.Knoblauch * dipPreis) });
    if (anzahl['Kräuter']) details.push({ name: anzahl['Kräuter'] + '× Kräuter-Dip', price: rund(anzahl['Kräuter'] * dipPreis) });
    return details;
  }

  // Extras aus einer festen Liste {Name: Preis}
  function listenExtras(namen, liste) {
    const details = [];
    for (const z of namen) {
      if (!hat(liste, z) || typeof liste[z] !== 'number' || !(liste[z] >= 0)) return null;
      details.push({ name: z, price: liste[z] });
    }
    return details;
  }

  // Grundpreis und Extras einer Position nach der heutigen Karte, oder null
  function bepreisen(a, extras, karte) {
    if (!a || a.ausverkauft || !preisOk(a.preis)) return null;
    let details;

    switch (a.art) {
      case 'pizza': {
        // erstes Extra ist die Größe; 28 cm kostet den Aufschlag des Artikels (data-s28)
        const m = /^(22|28) cm$/.exec(extras[0] || '');
        if (!m) return null;
        const auf = m[1] === '28' ? a.s28 : 0;
        if (typeof auf !== 'number' || !(auf >= 0)) return null;
        const rest = listenExtras(extras.slice(1), karte.pizzaExtras);
        if (!rest) return null;
        details = [{ name: extras[0], price: auf }].concat(rest);
        break;
      }
      case 'pasta':
        details = listenExtras(extras, karte.pastaExtras);
        break;
      case 'salat':
        details = listenExtras(extras, karte.salatExtras);
        break;
      case 'pb': {
        // Pizzabrötchen nach Wunsch: bis zu pbMax Zutaten inklusive, danach Dips
        const zutaten = extras.filter(z => !DIP.test(z));
        const dips = dipsBepreisen(extras.filter(z => DIP.test(z)), karte.dipPreis);
        const erlaubt = Array.isArray(karte.pbZutaten) ? karte.pbZutaten : [];
        if (!dips || zutaten.length > (karte.pbMax || 0)) return null;
        if (zutaten.some((z, i) => !erlaubt.includes(z) || zutaten.indexOf(z) !== i)) return null;
        details = zutaten.map(z => ({ name: z, price: 0 })).concat(dips);
        break;
      }
      case 'dip':
        details = dipsBepreisen(extras, karte.dipPreis);
        break;
      case 'familie': {
        const f = karte.familie || {};
        if (!Array.isArray(f.extras) || !preisOk(f.preis)) return null;
        details = [];
        for (const z of extras) {
          if (!f.extras.includes(z)) return null;
          details.push({ name: z, price: details.length < (f.frei || 0) ? 0 : f.preis });
        }
        break;
      }
      case 'fest':
        // Artikel ohne Auswahl. Mit Extras lässt er sich nicht sicher nachbauen.
        details = extras.length ? null : [];
        break;
      default:
        return null;
    }
    return details ? { grund: a.preis, details } : null;
  }

  /**
   * @param {Array} positionen  items der alten Bestellung (POST /api/account/reorder/:id)
   * @param {object} karte      von der Seite gelesen, siehe karteLesen in index.html
   * @returns {{ korb: Array, fehlt: string[] }}
   */
  function korbAusBestellung(positionen, karte) {
    const korb = [], fehlt = [];
    const idBasis = Number(karte.idBasis) || 0;
    (Array.isArray(positionen) ? positionen : []).forEach((pos, i) => {
      if (!pos || typeof pos !== 'object') return;
      const name = text(pos.name);
      if (!name || istGratis(pos, name)) return;
      const extras = extrasNamen(pos);

      let preis = null;
      if (hat(karte.artikel, name)) {
        preis = bepreisen(eintragWaehlen(karte.artikel[name], pos.price), extras, karte);
      } else if (hat(karte.upsell, name)) {
        // Zusatzartikel aus „Dazu noch etwas?“: Preis von dessen Knopf, ohne Extras
        const u = karte.upsell[name];
        if (u && !u.ausverkauft && preisOk(u.preis) && !extras.length) preis = { grund: u.preis, details: [] };
      }
      if (!preis) { fehlt.push(name); return; }

      const basePreis = rund(preis.grund + preis.details.reduce((s, e) => s + e.price, 0));
      const qty = menge(pos.qty);
      korb.push({
        id: idBasis + i, name, preis: rund(basePreis * qty), basePreis, qty,
        extraDetails: preis.details, note: text(pos.note).slice(0, 150),
      });
    });
    return { korb, fehlt };
  }

  // Neue Positionen in den bestehenden Warenkorb legen: gleiche Zeilen zusammenfassen
  function zusammenfuehren(bestehend, neu) {
    const korb = (Array.isArray(bestehend) ? bestehend : []).slice();
    for (const n of neu) {
      const k = schluessel(n);
      const da = korb.find(i => i && !i.isFree && schluessel(i) === k);
      if (da) {
        da.basePreis = da.basePreis || n.basePreis;
        da.qty = (da.qty || 1) + n.qty;
        da.preis = rund(da.basePreis * da.qty);
      } else {
        korb.push(n);
      }
    }
    return korb;
  }

  const api = { korbAusBestellung, zusammenfuehren };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else wurzel.Nachbestellen = api;
})(typeof window !== 'undefined' ? window : this);
