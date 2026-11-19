// Abrechnung, wie sie bis zur PayPal-Vorbereitung in server.js stand: wortgleich aus
// origin/main 4a1fa5d (Live-Stand 19.11.2026), automatisch ausgeschnitten mit
// testhilfe/aus-server.js. Nur fuer test/paypal-bericht.test.js - der Test vergleicht die
// neue Abrechnung damit (ohne PayPal muss alles centgenau und wortgleich bleiben).
// Die Hilfen (PDF-Konstanten, pdfFmt, pdfTableRow, svcText, stripeDirekt) kommen aus dem
// aktuellen server.js bzw. stripe-direkt.js (dort unveraendert).
'use strict';
module.exports = function vorPaypal({ stripeDirekt, PDF_SV, PDF_BASE, PDF_DOMAIN, PDF_M, PDF_W, PDF_FT, pdfFmt, pdfTableRow, svcText }) {
function berichtAbrechnung(orders, mitFixkosten) {
  return stripeDirekt.berichtAbrechnung(orders, mitFixkosten, { sv: PDF_SV, grund: PDF_BASE, domain: PDF_DOMAIN });
}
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
  doc.y += 8;
  const ay = doc.y;
  doc.rect(PDF_M, ay, PDF_W, 28).fill('#e8f5e9');
  doc.font('Helvetica-Bold').fontSize(12).fillColor('#2e7d32').text('Ihnen bleiben nach allen Gebühren', PDF_M+10, ay+8, { width: PDF_W*0.65 });
  doc.font('Helvetica-Bold').fontSize(13).fillColor('#2e7d32').text(pdfFmt(a.bleibt), PDF_M+2, ay+8, { width: PDF_W-4, align: 'right' });
  doc.y = ay + 28 + 3;
  doc.font('Helvetica').fontSize(7.5).fillColor('#888')
    .text((a.offen ? `Kasse ${pdfFmt(a.umsatzLaden)} – offener Betrag ${pdfFmt(a.offen)}` : `Überweisung ${pdfFmt(a.ueberweisung)} + Kasse ${pdfFmt(a.umsatzLaden)}`)
      + (a.nDirekt ? ` + Stripe-Konto ${pdfFmt(a.verbleibtDirekt)} – Servicegebühr per Lastschrift ${pdfFmt(a.svcDirekt)}` : ''), PDF_M+10, doc.y, { width: PDF_W-20 });
  doc.y += 14;
}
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
      + `<br><b>Servicegebühr per SEPA einziehen:</b> ${eur(a.svcDirekt)} (${a.nDirekt} Bestellungen)` : '');
}
return { berichtAbrechnung, pdfAbrechnung, stripeGebDirektText, direktHinweis, abrechnungMailZeilen, abrechnungOwnerText };
};
