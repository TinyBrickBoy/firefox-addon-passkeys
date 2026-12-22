// Startet Firefox über WebDriver BiDi (puppeteer-core) und steuert das Add-on.
//
// Wie der Bestätigungs-Dialog bedient wird:
// Ab 1.2.5 liegt der Dialog in einem geschlossenen Shadow Root, nimmt nur
// echte Klicks (isTrusted) an und ist die ersten 500 ms gesperrt. Anfangs hat
// "Abbrechen" den Fokus. Der Test benutzt deshalb echte Eingaben über BiDi
// (input.performActions erzeugt vertrauenswürdige Ereignisse wie ein Nutzer):
// 700 ms warten, dann Tab (Fokus springt auf den nun freigegebenen Bestätigen-
// Knopf) und Enter. Abbrechen ist Enter direkt nach dem Öffnen (Fokus liegt auf
// "Abbrechen") oder Escape.
// Ältere Versionen haben einen offenen Shadow Root und setzen keinen Fokus.
// Dort wird die Position des Knopfs ausgelesen und mit der Maus geklickt,
// ebenfalls als echte Eingabe.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const puppeteer = require('puppeteer-core');

const ADDON_ID = 'linux-passkey-manager@tinybrickboy';
// Feste interne UUID, damit die Seiten des Add-ons eine bekannte Adresse haben
const ADDON_UUID = '6f1c2a3e-0e2d-4b8f-9a51-e2e0000c0ffe';
const EXT_ORIGIN = `moz-extension://${ADDON_UUID}`;

const ARM_WAIT_MS = 700;

function findFirefox(explicit) {
  const candidates = [explicit, process.env.FIREFOX_BIN];
  for (const c of candidates) if (c) return c;
  for (const name of ['firefox', 'firefox-esr']) {
    try {
      return execFileSync('which', [name], { encoding: 'utf8' }).trim();
    } catch (err) {
      // nächsten Namen probieren
    }
  }
  throw new Error('Firefox nicht gefunden, mit --firefox <pfad> oder FIREFOX_BIN angeben');
}

/** Startet Firefox mit frischem Profil. */
async function launchFirefox({ headed = false, firefox } = {}) {
  const browser = await puppeteer.launch({
    browser: 'firefox',
    executablePath: findFirefox(firefox),
    headless: !headed,
    // Ohne Systemzugriff verweigert BiDi die Navigation zu moz-extension://
    // (Popup und Passkey-Liste des Add-ons). Firefox 162 liest dafür die
    // Umgebungsvariable, neuere Versionen auch den Schalter.
    args: ['--remote-allow-system-access'],
    env: { ...process.env, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: '1' },
    extraPrefsFirefox: {
      'extensions.webextensions.uuids': JSON.stringify({ [ADDON_ID]: ADDON_UUID }),
      // Nichts nachladen, was die Tests stören könnte
      'app.update.enabled': false,
      'extensions.update.enabled': false,
      'browser.shell.checkDefaultBrowser': false,
      'datareporting.policy.dataSubmissionEnabled': false,
      'toolkit.telemetry.enabled': false,
    },
  });
  return browser;
}

/**
 * Installiert das Add-on aus einem Ordner als temporäres Add-on.
 * Ist es schon installiert (gleiche ID), ersetzt Firefox es an Ort und Stelle
 * wie bei einem Update, storage.local bleibt erhalten.
 */
async function installAddon(browser, dir) {
  await browser.installExtension(dir);
}

// ─── Seiten des Add-ons ───────────────────────────────────────────────────────

/** Öffnet eine Seite des Add-ons (Pfad relativ zum Add-on) in einem neuen Tab. */
async function openExtPage(browser, file) {
  const page = await browser.newPage();
  const url = `${EXT_ORIGIN}/${file}`;
  // Bei moz-extension:// meldet puppeteer das Ende der Navigation nicht (die
  // Seite wechselt in den Prozess der Erweiterungen). Deshalb nicht auf goto()
  // warten, sondern selbst prüfen, ob die Seite geladen ist.
  page.goto(url, { timeout: 15000 }).catch(() => {});
  const deadline = Date.now() + 15000;
  for (;;) {
    const ready = await page.evaluate(u => location.href === u && document.readyState === 'complete', url)
      .catch(() => false);
    if (ready) break;
    if (Date.now() > deadline) {
      await page.close().catch(() => {});
      throw new Error('Seite des Add-ons lädt nicht: ' + url);
    }
    await sleep(50);
  }
  return page;
}

async function openPopup(browser) {
  const page = await openExtPage(browser, 'popup/popup.html');
  // Liste (oder ab 1.3 das Entsperr-Formular) ist da, sobald "loading" versteckt ist
  await page.waitForFunction(() => document.getElementById('loading').classList.contains('hidden'), { timeout: 10000 });
  return page;
}

/**
 * Führt eine Funktion im Kontext einer Seite des Add-ons aus (dort gibt es
 * browser.runtime und browser.storage) und schließt die Seite wieder.
 */
async function extEval(browser, fn, ...args) {
  const page = await openExtPage(browser, 'popup/popup.html');
  try {
    return await page.evaluate(fn, ...args);
  } finally {
    await page.close().catch(() => {});
  }
}

/**
 * Startet das Add-on neu (runtime.reload()), wie beim Start von Firefox:
 * Die Hintergrund-Seite beginnt von vorn, storage.local bleibt.
 */
async function reloadAddon(browser) {
  const page = await openExtPage(browser, 'popup/popup.html');
  await page.evaluate(() => { setTimeout(() => browser.runtime.reload(), 50); });
  await sleep(1000);
  await page.close().catch(() => {});
  const deadline = Date.now() + 15000;
  for (;;) {
    try {
      const ok = await extEval(browser, () => browser.runtime.sendMessage({ action: 'vault-status' })
        .then(s => !!s, () => false));
      if (ok) return;
    } catch (err) {
      // Add-on startet noch
    }
    if (Date.now() > deadline) throw new Error('Add-on startet nach runtime.reload() nicht wieder');
    await sleep(200);
  }
}

/** Sucht einen offenen Tab oder ein Fenster des Add-ons, dessen Adresse part enthält. */
async function findExtPage(browser, part, timeout = 10000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    for (const page of await browser.pages()) {
      // page.url() bleibt bei moz-extension:// oft about:blank, deshalb fragen
      const href = await page.evaluate(() => location.href).catch(() => '');
      if (href.startsWith(EXT_ORIGIN) && href.includes(part)) return page;
    }
    if (Date.now() > deadline) return null;
    await sleep(100);
  }
}

/** Passkeys direkt aus dem Hintergrund und so, wie das Popup sie anzeigt. */
async function readPasskeys(browser) {
  const page = await openPopup(browser);
  try {
    return await page.evaluate(async () => {
      const listed = await browser.runtime.sendMessage({ action: 'list-passkeys' });
      // Ab 1.3 mit gesperrtem Master-Passwort: keine Liste
      const passkeys = listed.passkeys || [];
      const shown = [...document.querySelectorAll('#list .item')].map(li => ({
        site: li.querySelector('.item-site').textContent,
        rpId: li.querySelector('.item-site').title,
        user: li.querySelector('.item-user').textContent,
      }));
      const store = await browser.storage.local.get(null);
      return {
        passkeys: passkeys.map(pk => ({
          credentialId: pk.credentialId, rpId: pk.rpId, userName: pk.userName, counter: pk.counter,
        })),
        shown,
        storageKeys: Object.keys(store).sort(),
        deletedPasskeys: store.deletedPasskeys || null,
        version: browser.runtime.getManifest().version,
        locked: listed.error === 'locked',
      };
    });
  } finally {
    await page.close();
  }
}

/** Liest eine Datei des installierten Add-ons, um zu prüfen, welcher Code läuft. */
async function readInstalledFile(browser, file) {
  const page = await openPopup(browser);
  try {
    return await page.evaluate(f => fetch(browser.runtime.getURL(f)).then(r => r.text()), file);
  } finally {
    await page.close();
  }
}

/** Löscht einen Passkey über die Oberfläche des Popups (✕ und Bestätigen). */
async function deleteViaPopup(browser, userName) {
  const page = await openPopup(browser);
  try {
    const index = await page.evaluate(name => [...document.querySelectorAll('#list .item')]
      .findIndex(li => li.querySelector('.item-user').textContent === name), userName);
    if (index < 0) throw new Error(`Passkey von ${userName} nicht im Popup`);
    const buttons = await page.$$('#list .item .btn-del');
    await buttons[index].click();
    await page.waitForSelector('#dialog:not(.hidden)');
    await page.click('#btn-confirm');
    await page.waitForFunction(name => ![...document.querySelectorAll('#list .item .item-user')]
      .some(el => el.textContent === name), { timeout: 5000 }, userName);
  } finally {
    await page.close();
  }
}

// ─── Bestätigungs-Dialog in der Seite ────────────────────────────────────────

// Läuft in der Seite: Findet den Dialog des Add-ons, egal welche Version
function dialogProbe() {
  const roots = [...document.documentElement.children].filter(e => e.tagName !== 'HEAD' && e.tagName !== 'BODY');
  for (const root of roots) {
    // ab 1.2.0 ein <dialog> mit <div>-Host, 1.1.0 nur der <div>-Host
    const host = root.tagName === 'DIALOG' ? root.firstElementChild : root;
    if (!host) continue;
    const shadow = host.shadowRoot;
    const info = { present: true, tag: root.tagName, openShadow: !!shadow };
    if (shadow) {
      const title = shadow.querySelector('.title');
      const btn = shadow.querySelector('.btn-confirm');
      info.title = title ? title.textContent : null;
      info.isError = !!(title && title.classList.contains('error'));
      if (btn) {
        const r = btn.getBoundingClientRect();
        info.confirm = { x: r.x + r.width / 2, y: r.y + r.height / 2 };
        // Trifft ein Klick an dieser Stelle wirklich den Knopf?
        info.hit = shadow.elementFromPoint(info.confirm.x, info.confirm.y) === btn;
      }
    }
    return info;
  }
  return { present: false };
}

async function dialogState(page) {
  return page.evaluate(dialogProbe);
}

async function waitForDialog(page, timeout = 10000) {
  // dialogProbe liefert immer ein Objekt, gewartet wird auf present
  const handle = await page.waitForFunction(`(${dialogProbe})().present`, { timeout, polling: 50 }).catch(() => null);
  if (!handle) throw new Error('Kein Dialog des Add-ons erschienen');
  await handle.dispose();
  return dialogState(page);
}

async function waitForNoDialog(page, timeout = 5000) {
  await page.waitForFunction(() => {
    const roots = [...document.documentElement.children].filter(e => e.tagName !== 'HEAD' && e.tagName !== 'BODY');
    return roots.length === 0;
  }, { timeout, polling: 50 });
}

/** Bestätigt den Dialog mit echten Eingaben (siehe oben). */
async function confirmDialog(page) {
  const info = await waitForDialog(page);
  // Sperrzeit (ab 1.2.5) und Einblend-Animation abwarten
  await sleep(ARM_WAIT_MS);
  if (info.openShadow) {
    // Warten, bis der Knopf an derselben Stelle bleibt und getroffen wird
    let prev = null;
    let now = null;
    for (let i = 0; i < 50; i++) {
      now = await dialogState(page);
      if (now.confirm && now.hit && prev && prev.confirm
        && prev.confirm.x === now.confirm.x && prev.confirm.y === now.confirm.y) break;
      prev = now;
      now = null;
      await sleep(50);
    }
    if (!now) throw new Error('Bestätigen-Knopf nicht gefunden oder verdeckt');
    await page.mouse.click(now.confirm.x, now.confirm.y);
  } else {
    await page.keyboard.press('Tab');
    await page.keyboard.press('Enter');
  }
  await waitForNoDialog(page);
  return info;
}

/** Bricht den Dialog mit echten Eingaben ab: 'enter' (Fokus auf Abbrechen) oder 'escape'. */
async function cancelDialog(page, how = 'escape') {
  const info = await waitForDialog(page);
  await sleep(100);
  await page.keyboard.press(how === 'enter' ? 'Enter' : 'Escape');
  await waitForNoDialog(page);
  return info;
}

/**
 * Startet eine Funktion der Testseite (window.rp.register/login), ohne auf
 * sie zu warten. Das Ergebnis liegt danach in window.__e2e[key].
 */
async function startInPage(page, key, expression) {
  await page.evaluate((k, expr) => {
    window.__e2e = window.__e2e || {};
    window.__e2e[k] = { done: false };
    // eslint-disable-next-line no-eval
    Promise.resolve().then(() => (0, eval)(expr))
      .then(value => { window.__e2e[k] = { done: true, value }; })
      .catch(err => { window.__e2e[k] = { done: true, value: { error: { name: err.name, message: err.message } } }; });
  }, key, expression);
}

async function resultInPage(page, key, timeout = 15000) {
  const handle = await page.waitForFunction(k => window.__e2e && window.__e2e[k] && window.__e2e[k].done,
    { timeout, polling: 50 }, key);
  await handle.dispose();
  return page.evaluate(k => window.__e2e[k].value, key);
}

async function pendingInPage(page, key) {
  return page.evaluate(k => !(window.__e2e && window.__e2e[k] && window.__e2e[k].done), key);
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// ─── Alte Versionen aus Git ──────────────────────────────────────────────────

/** Packt einen Versions-Tag in einen Ordner aus, mit der Version des Tags. */
function exportTag(repo, tag, dest) {
  fs.mkdirSync(dest, { recursive: true });
  const tar = execFileSync('git', ['-C', repo, 'archive', '--format=tar', tag], { maxBuffer: 256 * 1024 * 1024 });
  execFileSync('tar', ['-x', '-C', dest], { input: tar });
  // Der Release-Workflow schreibt die Version aus dem Tag in die manifest.json,
  // im Tag selbst steht teils noch die vorige. Wie beim echten Release setzen.
  const file = path.join(dest, 'manifest.json');
  const version = tag.replace(/^v/, '');
  const manifest = fs.readFileSync(file, 'utf8')
    .replace(/("version"\s*:\s*")[^"]*(")/, `$1${version}$2`);
  fs.writeFileSync(file, manifest);
  return dest;
}

function versionTags(repo) {
  return execFileSync('git', ['-C', repo, 'tag', '-l'], { encoding: 'utf8' })
    .split('\n')
    .filter(tag => /^v?\d+\.\d+\.\d+$/.test(tag))
    .sort((a, b) => {
      const pa = a.replace(/^v/, '').split('.').map(Number);
      const pb = b.replace(/^v/, '').split('.').map(Number);
      return pa[0] - pb[0] || pa[1] - pb[1] || pa[2] - pb[2];
    });
}

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

module.exports = {
  ADDON_ID, ADDON_UUID,
  launchFirefox, installAddon, openExtPage, openPopup, extEval, reloadAddon, findExtPage, readPasskeys, readInstalledFile, deleteViaPopup,
  dialogState, waitForDialog, waitForNoDialog, confirmDialog, cancelDialog,
  startInPage, resultInPage, pendingInPage, sleep,
  exportTag, versionTags, tempDir,
};
