// Seite als Symbol auf dem Handy: Manifest, Symbole, Tipp nach der Bestellung (app-tipp.js,
// seo-einsetzen.js, app-symbole.py). Läuft ohne Browser: npm test
const test   = require('node:test');
const assert = require('node:assert/strict');
const fs     = require('node:fs');
const path   = require('node:path');
const A = require('../app-tipp');

const wurzel = path.join(__dirname, '..');
const index  = fs.readFileSync(path.join(wurzel, 'index.html'), 'utf8');
const stamm  = require('../stammdaten.json');

// Breite und Höhe aus dem PNG-Kopf (IHDR)
function pngMass(datei) {
  const b = fs.readFileSync(path.join(wurzel, datei));
  assert.equal(b.toString('ascii', 1, 4), 'PNG', datei);
  return [b.readUInt32BE(16), b.readUInt32BE(20)];
}

test('Plattform und Text des Tipps', () => {
  assert.equal(A.plattform('Mozilla/5.0 (iPhone; CPU iPhone OS 17_2 like Mac OS X)', 5), 'ios');
  assert.equal(A.plattform('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Safari', 5), 'ios');      // iPad mit Mac-Kennung
  assert.equal(A.plattform('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome', 0), 'andere');
  assert.equal(A.plattform('Mozilla/5.0 (Linux; Android 14; Pixel 8)', 5), 'android');
  const t = p => A.tippText(p).map(x => x.t).join('');
  assert.match(t('ios'), /„Teilen“ und dann auf „Zum Home-Bildschirm“/);
  assert.match(t('android'), /„App installieren“/);
  assert.match(t('andere'), /iPhone: Teilen → „Zum Home-Bildschirm“\. Android: Menü → „App installieren“/);
});

test('App-Symbole aus dem Logo liegen in der richtigen Größe vor', () => {
  for (const [datei, mass] of [['img/app/symbol-192.png', [192, 192]], ['img/app/symbol-512.png', [512, 512]],
    ['img/app/symbol-512-maskable.png', [512, 512]], ['img/app/apple-touch-icon.png', [180, 180]]]) {
    assert.deepEqual(pngMass(datei), mass, datei);
  }
  assert.equal(stamm.seo.logo, 'img/amoura-logo.png');
  assert.ok(fs.existsSync(path.join(wurzel, stamm.seo.logo)));
});

test('Tipp hängt im Bestätigungsfenster, erscheint nach dem Absenden, nicht als App', () => {
  assert.match(index, /<p id="app-tipp" class="app-tipp" hidden><\/p>/);
  const fenster = index.slice(index.indexOf('<div id="dankeModal"'), index.indexOf('<!-- Upsell Modal -->'));
  assert.match(fenster, /id="app-tipp"/);
  assert.match(index, /function starteWarten\(daten\) \{\n[^\n]*\n\s*if \(window\.AppTipp\) AppTipp\.zeigen\(\);/);
  assert.match(index, /AppTipp\.verbergen\(\)/);
  assert.match(index, /<script src="app-tipp\.js"><\/script>/);
  const quelle = fs.readFileSync(path.join(wurzel, 'app-tipp.js'), 'utf8');
  assert.match(quelle, /display-mode: standalone/);
  assert.doesNotMatch(quelle, /localStorage|sessionStorage|innerHTML/);
});
