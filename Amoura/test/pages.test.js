// GitHub Pages (.github/workflows/deploy-amoura.yml im Wurzelordner des Repos): veröffentlicht wird nur
// eine Erlaubt-Liste aus Amoura/, nicht der ganze Ordner. Prüft, dass alles, was die vier Seiten laden,
// auf der Liste steht, und dass Servercode, Berichte (PDFs/), Daten und Skripte nicht darauf stehen.
const test   = require('node:test');
const assert = require('node:assert/strict');
const fs     = require('node:fs');
const path   = require('node:path');

const wurzel = path.join(__dirname, '..');
const yml = fs.readFileSync(path.join(wurzel, '..', '.github', 'workflows', 'deploy-amoura.yml'), 'utf8');
const SEITEN = ['index.html', 'account.html', 'impressum.html', 'datenschutz.html'];

function liste() {
  const dateien = /for f in ([\s\S]*?); do/.exec(yml);
  const ordner  = /for d in ([\s\S]*?); do/.exec(yml);
  assert.ok(dateien && ordner, 'Erlaubt-Liste im Workflow nicht gefunden');
  const teile = t => t.replace(/\\\n/g, ' ').split(/\s+/).filter(Boolean);
  return { dateien: teile(dateien[1]), ordner: teile(ordner[1]) };
}

// Lokale Pfade, die eine Seite lädt: src/href-Attribute, url(...) und 'img/…'-Pfade im Skript
function geladen(datei) {
  const html = fs.readFileSync(path.join(wurzel, datei), 'utf8');
  const pfade = new Set();
  for (const m of html.matchAll(/\b(?:src|href)\s*=\s*["']([^"'#][^"']*)["']/g)) pfade.add(m[1]);
  for (const m of html.matchAll(/url\(\s*['"]?([^'")]+)['"]?\s*\)/g)) pfade.add(m[1]);
  for (const m of html.matchAll(/['"]((?:img|fonts|vendor)\/[^'"]+)['"]/g)) pfade.add(m[1]);
  return [...pfade]
    .filter(p => !/^(https?:|mailto:|tel:|javascript:|data:|\/\/)/.test(p))
    .filter(p => !p.includes('${') && !p.includes("' +"))
    .map(p => p.split(/[?#]/)[0]);
}

test('Workflow lädt nur _site hoch, nicht den ganzen Ordner Amoura/', () => {
  assert.match(yml, /upload-pages-artifact@v3\s*\n\s*with:\s*\n\s*path: '_site'/);
  assert.doesNotMatch(yml, /path: '\.\/Amoura'|path: '\.'/);
  assert.match(yml, /paths:\s*\n\s*- 'Amoura\/\*\*'/);              // Auslöser unverändert
  // Die Kopie im Ordner Amoura/ (GitHub führt sie nicht aus) bleibt gleich, damit niemand die alte liest
  assert.equal(fs.readFileSync(path.join(wurzel, '.github', 'workflows', 'deploy-amoura.yml'), 'utf8'), yml);
});

test('alles, was die vier Seiten laden, steht auf der Erlaubt-Liste und liegt im Ordner', () => {
  const { dateien, ordner } = liste();
  for (const s of SEITEN) assert.ok(dateien.includes(s), s);
  for (const f of ['CNAME', 'manifest.webmanifest', 'robots.txt', 'sitemap.xml']) assert.ok(dateien.includes(f), f);
  for (const s of SEITEN) {
    for (const p of geladen(s)) {
      const drin = dateien.includes(p) || ordner.some(o => p.startsWith(o + '/'));
      assert.ok(drin, `${s} lädt ${p}, der Workflow veröffentlicht es nicht`);
      assert.ok(fs.existsSync(path.join(wurzel, p)), `${p} fehlt im Ordner`);
    }
  }
  // Manifest: Symbole liegen in img/
  const m = JSON.parse(fs.readFileSync(path.join(wurzel, 'manifest.webmanifest'), 'utf8'));
  for (const i of m.icons) assert.ok(i.src.startsWith('img/') && fs.existsSync(path.join(wurzel, i.src)), i.src);
  // Schriften, die die Stylesheets laden
  for (const css of ['fonts/fonts.css', 'vendor/fontawesome/css/all.min.css']) {
    const t = fs.readFileSync(path.join(wurzel, css), 'utf8');
    for (const u of t.matchAll(/url\(\s*['"]?([^'")]+)['"]?\s*\)/g)) {
      if (/^data:/.test(u[1])) continue;
      const p = path.join(path.dirname(css), u[1].split(/[?#]/)[0]);
      // Font Awesome verweist auch auf brands, regular, v4compatibility und .ttf; die lagen nie im Repo,
      // die Seite nutzt nur fa-solid-900.woff2
      if (css.startsWith('vendor/') && !/fa-solid-900\.woff2$/.test(p)) continue;
      assert.ok(fs.existsSync(path.join(wurzel, p)), `${css} lädt ${p}, fehlt`);
    }
  }
  for (const f of dateien) assert.ok(fs.existsSync(path.join(wurzel, f)), `${f} fehlt im Ordner`);
  for (const o of ordner) assert.ok(fs.statSync(path.join(wurzel, o)).isDirectory(), `${o} ist kein Ordner`);
});

test('Berichte, Servercode, Daten, Skripte und Tests sind nicht öffentlich', () => {
  const { dateien, ordner } = liste();
  const alles = [...dateien, ...ordner];
  const verboten = ['PDFs', 'Menü', 'test', 'node_modules', '.github', '.git', '.env', '.',
    'server.js', 'package.json', 'package-lock.json', 'stammdaten.json', 'env-example.txt', 'gitignore.txt',
    'bestellung.js', 'kasse.js', 'auto-annahme.js', 'aktion.js', 'printnode-helper.js', 'stripe-direkt.js', 'stripe-direkt.test.js',
    'zaehlung-server.js', 'beliebt-server.js', 'werbung-server.js', 'werkzeug-server.js', 'bestellmails.js',
    'seo-einsetzen.js', 'app-symbole.py', 'generate_april_reports.js', 'generate_mai_bericht_amoura.js'];
  for (const v of verboten) assert.ok(!alles.includes(v), `${v} darf nicht auf die Liste`);
  // Keine .md, Server-Bausteine oder Berichte; jede veröffentlichte .js-Datei wird von einer Seite eingebunden
  for (const f of dateien) assert.ok(!/\.(md|pdf|py|json|txt)$/i.test(f) || ['robots.txt'].includes(f), f);
  const eingebunden = new Set(SEITEN.flatMap(geladen));
  for (const f of dateien.filter(x => x.endsWith('.js'))) assert.ok(eingebunden.has(f), `${f} steht auf der Liste, keine Seite lädt es`);
  // In den veröffentlichten Ordnern liegt nur, was der Browser braucht
  for (const o of ordner) {
    const unpassend = fs.readdirSync(path.join(wurzel, o), { recursive: true })
      .filter(f => /\.(js|json|py|md|txt|tsv|env|pdf)$/i.test(f));
    assert.deepEqual(unpassend, [], o);
  }
  // Nichts auf den Seiten verlinkt die Berichte
  for (const s of SEITEN) assert.doesNotMatch(fs.readFileSync(path.join(wurzel, s), 'utf8'), /PDFs\//, s);
});
