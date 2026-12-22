// Die Szenarien der Ende-zu-Ende-Tests. Jedes Szenario bekommt ein frisches
// Firefox-Profil und eine frische Relying Party.

const fs = require('fs');
const ff = require('./lib/firefox');
const { startRelyingParty } = require('./lib/rp-server');

// 1.0.0 wurde nie getaggt (9985b73 ohne, 5ce0bd9 mit fester Add-on-ID). Die
// Migration dieser Stände prüft tests/upgrade.test.js ohne Browser.
const UNTAGGED_NOTE = '1.0.0 (9985b73, 5ce0bd9) ohne Tag, hier übersprungen; '
  + 'abgedeckt von tests/upgrade.test.js';

class Failure extends Error {}
// Szenario passt nicht zum Add-on (z. B. Funktion fehlt), mit Hinweis
class Skip extends Error {}

function expect(condition, message, details) {
  if (!condition) {
    const extra = details === undefined ? '' : '\n      ' + JSON.stringify(details);
    throw new Failure(message + extra);
  }
}

/** Startet Relying Party und Firefox, installiert ein Add-on und räumt danach auf. */
async function session(ctx, addonDir, fn) {
  const rp = await startRelyingParty();
  const browser = await ff.launchFirefox({ headed: ctx.headed, firefox: ctx.firefox });
  try {
    await ff.installAddon(browser, addonDir);
    return await fn({ rp, browser });
  } finally {
    await browser.close().catch(() => {});
    await rp.close();
  }
}

async function openRp(browser, origin) {
  const page = await browser.newPage();
  await page.goto(origin + '/');
  await page.waitForFunction(() => window.rp, { timeout: 10000 });
  return page;
}

/** Registriert über die Testseite und bestätigt den Dialog wie ein Nutzer. */
async function register(page, username, options) {
  await ff.startInPage(page, 'reg-' + username, `rp.register(${JSON.stringify(username)}, ${JSON.stringify(options || {})})`);
  await ff.confirmDialog(page);
  const result = await ff.resultInPage(page, 'reg-' + username);
  expect(result.verification && result.verification.verified,
    `Registrierung von ${username} vom Server nicht bestätigt`, result);
  return result;
}

let loginCount = 0;
async function login(page, options) {
  const key = 'login-' + (++loginCount);
  await ff.startInPage(page, key, `rp.login(${JSON.stringify(options || {})})`);
  await ff.confirmDialog(page);
  const result = await ff.resultInPage(page, key);
  expect(result.verification && result.verification.verified, 'Anmeldung vom Server nicht bestätigt', result);
  return result;
}

function registrations(rp) {
  return rp.state.log.filter(e => e.endpoint === 'register' && e.ok).length;
}

// ─── a. Registrieren und Anmelden ────────────────────────────────────────────

async function scenarioRegisterLogin(ctx, log) {
  await session(ctx, ctx.addonDir, async ({ rp, browser }) => {
    const page = await openRp(browser, rp.origin);

    const reg = await register(page, 'alice');
    log(`Registrierung vom Server geprüft (fmt ${reg.verification.fmt}, Zähler ${reg.verification.counter})`);

    const first = await login(page);
    expect(first.verification.credentialId === reg.credentialId, 'Anmeldung mit einem anderen Passkey', first);
    expect(first.verification.username === 'alice', 'Anmeldung als falscher Nutzer', first);
    log(`1. Anmeldung geprüft, Zähler ${first.verification.previousCounter} → ${first.verification.newCounter}`);

    const second = await login(page);
    expect(second.verification.newCounter > first.verification.newCounter, 'Zähler stieg nicht', second);
    log(`2. Anmeldung geprüft, Zähler ${second.verification.previousCounter} → ${second.verification.newCounter}`);

    const stored = await ff.readPasskeys(browser);
    expect(stored.passkeys.length === 1, 'Add-on sollte genau einen Passkey haben', stored);
    expect(stored.passkeys[0].counter === second.verification.newCounter,
      'Zähler im Add-on passt nicht zum Server', stored);
    expect(stored.shown.length === 1 && stored.shown[0].user === 'alice', 'Popup zeigt den Passkey nicht', stored);
    log('Popup zeigt den Passkey mit passendem Zähler');
  });
}

// ─── b. Feature-Erkennung und toJSON() ───────────────────────────────────────

async function scenarioFeatures(ctx, log) {
  await session(ctx, ctx.addonDir, async ({ rp, browser }) => {
    const page = await openRp(browser, rp.origin);

    const features = await page.evaluate(async () => ({
      uvpaa: await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable(),
      caps: typeof PublicKeyCredential.getClientCapabilities === 'function'
        ? await PublicKeyCredential.getClientCapabilities() : null,
    }));
    expect(features.uvpaa === true, 'isUserVerifyingPlatformAuthenticatorAvailable() ist nicht true', features);
    log('isUserVerifyingPlatformAuthenticatorAvailable() → true');
    expect(features.caps && features.caps.userVerifyingPlatformAuthenticator === true
      && features.caps.passkeyPlatformAuthenticator === true, 'getClientCapabilities() unvollständig', features);
    log('getClientCapabilities(): userVerifyingPlatformAuthenticator und passkeyPlatformAuthenticator true');

    // Der Server bekommt hier das Ergebnis von toJSON() und prüft es vollständig
    const reg = await register(page, 'alice', { viaToJSON: true });
    const regJson = reg.toJSON;
    expect(regJson && regJson.type === 'public-key' && regJson.rawId === regJson.id
      && typeof regJson.response.attestationObject === 'string'
      && typeof regJson.response.clientDataJSON === 'string', 'toJSON() bei create() unvollständig', regJson);
    log('create(): toJSON() vom Server als Registrierung akzeptiert');

    const auth = await login(page, { viaToJSON: true });
    const authJson = auth.toJSON;
    expect(authJson && authJson.type === 'public-key' && typeof authJson.response.signature === 'string'
      && typeof authJson.response.authenticatorData === 'string', 'toJSON() bei get() unvollständig', authJson);
    log('get(): toJSON() vom Server als Anmeldung akzeptiert');
  });
}

// ─── c. Seite kann den Dialog nicht selbst bestätigen ────────────────────────

async function scenarioScriptedConfirm(ctx, log) {
  await session(ctx, ctx.addonDir, async ({ rp, browser }) => {
    const page = await openRp(browser, rp.origin);
    await register(page, 'alice');
    const before = await ff.readPasskeys(browser);

    // Die Seite versucht, an den geschlossenen Shadow Root zu kommen
    await page.evaluate(() => {
      window.__captured = [];
      const orig = Element.prototype.attachShadow;
      Element.prototype.attachShadow = function (init) {
        const root = orig.call(this, Object.assign({}, init, { mode: 'open' }));
        window.__captured.push(root);
        return root;
      };
    });

    await ff.startInPage(page, 'attack', "rp.register('mallory')");
    await ff.waitForDialog(page);
    // Erst nach der Sperrzeit angreifen, damit nicht nur die Sperre schützt
    await ff.sleep(800);
    const attack = await page.evaluate(() => {
      const dialog = document.querySelector('dialog');
      const host = dialog && dialog.firstElementChild;
      const targets = [dialog, host, document.activeElement].filter(Boolean);
      const fire = target => {
        target.click();
        target.dispatchEvent(new MouseEvent('click', { bubbles: true, composed: true }));
        for (const type of ['keydown', 'keypress', 'keyup']) {
          target.dispatchEvent(new KeyboardEvent(type, { key: 'Enter', code: 'Enter', bubbles: true, composed: true }));
        }
      };
      targets.forEach(fire);
      // Käme die Seite doch an einen Shadow Root, direkt auf "Bestätigen" klicken
      const roots = [host && host.shadowRoot, ...window.__captured].filter(Boolean);
      for (const root of roots) root.querySelectorAll('.btn-confirm').forEach(fire);
      // Überall auf der Fläche des Dialogs klicken lassen
      const r = (host || dialog).getBoundingClientRect();
      for (let x = r.left + 5; x < r.right; x += 25) {
        for (let y = r.top + 5; y < r.bottom; y += 25) {
          const hit = document.elementFromPoint(x, y);
          if (hit) {
            hit.click();
            hit.dispatchEvent(new MouseEvent('click', { bubbles: true, composed: true, clientX: x, clientY: y }));
          }
        }
      }
      return {
        hostShadowRoot: host ? host.shadowRoot !== null : null,
        captured: window.__captured.length,
        targets: targets.map(t => t.tagName),
      };
    });
    await ff.sleep(1500);
    expect(await ff.pendingInPage(page, 'attack'), 'Anfrage wurde durch Skript-Klicks beendet',
      await page.evaluate(() => window.__e2e.attack));
    expect((await ff.dialogState(page)).present, 'Dialog ist nach Skript-Klicks verschwunden');
    expect(registrations(rp) === 1, 'Server hat einen weiteren Passkey bekommen', rp.state.log);
    log('click()/dispatchEvent/elementFromPoint bestätigen nicht, Anfrage bleibt offen');
    expect(attack.hostShadowRoot === false, 'Seite sieht den Shadow Root des Dialogs', attack);
    expect(attack.captured === 0, 'Seite konnte den Shadow Root über attachShadow abgreifen', attack);
    log('Shadow Root bleibt für die Seite unerreichbar (auch über attachShadow-Hook)');

    await page.keyboard.press('Escape');
    const cancelled = await ff.resultInPage(page, 'attack');
    expect(cancelled.error && cancelled.error.name === 'NotAllowedError', 'Abbrechen danach fehlgeschlagen', cancelled);

    // Die Seite entfernt, schließt oder verändert den Dialog: Abbruch, nie Bestätigung
    const tampering = {
      'remove()': "document.querySelector('dialog').remove()",
      'close()': "document.querySelector('dialog').close()",
      'style.opacity': "document.querySelector('dialog').style.opacity = '0'",
      'inert': "document.querySelector('dialog').inert = true",
    };
    for (const [name, code] of Object.entries(tampering)) {
      for (const flow of ['register', 'login']) {
        const key = `tamper-${flow}-${name}`;
        const call = flow === 'register' ? "rp.register('mallory')" : 'rp.login()';
        await ff.startInPage(page, key, call);
        await ff.waitForDialog(page);
        await ff.sleep(800);
        await page.evaluate(c => (0, eval)(c), code);
        const result = await ff.resultInPage(page, key, 5000);
        expect(result.error && result.error.name === 'NotAllowedError',
          `${flow}: Dialog per ${name} manipuliert, Anfrage nicht abgebrochen`, result);
        await ff.waitForNoDialog(page);
      }
      log(`Seite manipuliert Dialog per ${name} → NotAllowedError (create und get)`);
    }

    const after = await ff.readPasskeys(browser);
    expect(after.passkeys.length === before.passkeys.length, 'Add-on hat zusätzliche Passkeys gespeichert', after);
    expect(after.passkeys[0].counter === before.passkeys[0].counter, 'Zähler wurde ohne Anmeldung erhöht', after);
    expect(registrations(rp) === 1 && !rp.state.log.some(e => e.endpoint === 'login'),
      'Server hat Registrierung oder Anmeldung bekommen', rp.state.log);
    log('Kein Passkey angelegt, keine Anmeldung, Zähler unverändert');
  });
}

// ─── d. Fremde Seite und rpId localhost ──────────────────────────────────────

// Läuft in der Seite: merkt sich, ob ein Dialog des Add-ons auftaucht
function watchForDialog() {
  window.__dialogSeen = false;
  new MutationObserver(records => {
    for (const r of records) {
      for (const node of r.addedNodes) {
        if (node.nodeType === 1 && node.tagName !== 'HEAD' && node.tagName !== 'BODY') window.__dialogSeen = true;
      }
    }
  }).observe(document.documentElement, { childList: true });
}

async function foreignGet(browser, origin, key) {
  const page = await openRp(browser, origin);
  await page.evaluate(watchForDialog);
  // timeout begrenzt einen eventuellen nativen Dialog von Firefox
  await ff.startInPage(page, key, "rp.login({ publicKey: { rpId: 'localhost', timeout: 3000 } })");
  // Hängt die Anfrage (z. B. an einem Dialog), zählt das als Fehlschlag unten
  const result = await ff.resultInPage(page, key, 15000)
    .catch(() => ({ error: { name: 'E2E-Timeout', message: 'keine Antwort in 15 s' } }));
  const dialogSeen = await page.evaluate(() => window.__dialogSeen);
  await page.close();
  return { result, dialogSeen };
}

async function scenarioForeignOrigin(ctx, log) {
  await session(ctx, ctx.addonDir, async ({ rp, browser }) => {
    const origins = [rp.foreignOrigin];
    // Firefox löst *.localhost auf Loopback auf, dann ist das eine zweite fremde Seite
    const evil = `http://evil.localhost:${rp.port}`;
    const probe = await browser.newPage();
    const evilOk = await probe.goto(evil + '/', { timeout: 5000 }).then(() => true, () => false);
    await probe.close();
    if (evilOk) origins.push(evil);
    else log('evil.localhost wird nicht aufgelöst, nur 127.0.0.1 geprüft');

    const before = {};
    for (const origin of origins) before[origin] = await foreignGet(browser, origin, 'before');

    const page = await openRp(browser, rp.origin);
    await register(page, 'alice');
    log('Passkey für localhost angelegt');

    for (const origin of origins) {
      const after = await foreignGet(browser, origin, 'after');
      expect(!after.dialogSeen && !before[origin].dialogSeen, `${origin}: Dialog des Add-ons erschienen`, after);
      expect(after.result.error, `${origin}: Seite bekam eine Assertion`, after.result);
      expect(JSON.stringify(after.result) === JSON.stringify(before[origin].result),
        `${origin}: Antwort verrät, ob ein Passkey existiert`, { before: before[origin].result, after: after.result });
      log(`${origin} fragt rpId localhost: kein Dialog, ${after.result.error.name}, `
        + 'gleiche Antwort mit und ohne Passkey');
    }
    expect(!rp.state.log.some(e => e.endpoint === 'login'), 'Server hat eine Anmeldung bekommen', rp.state.log);

    // create() mit fremder rpId darf keinen Passkey anlegen
    const foreign = await openRp(browser, rp.foreignOrigin);
    await foreign.evaluate(watchForDialog);
    await ff.startInPage(foreign, 'create', "rp.register('mallory')");
    let dialogShown = false;
    const info = await ff.waitForDialog(foreign, 3000).catch(() => null);
    if (info) {
      // Der Nutzer bestätigt: das Add-on muss trotzdem ablehnen
      dialogShown = true;
      await ff.sleep(700);
      await foreign.keyboard.press('Tab');
      await foreign.keyboard.press('Enter');
    }
    const created = await ff.resultInPage(foreign, 'create', 10000);
    dialogShown = await foreign.evaluate(() => window.__dialogSeen);
    expect(created.error && created.error.name === 'SecurityError',
      'create() mit rpId localhost auf 127.0.0.1 nicht mit SecurityError abgelehnt', created);
    const stored = await ff.readPasskeys(browser);
    expect(stored.passkeys.length === 1, 'Fremde Seite hat einen Passkey angelegt', stored);
    log('create() mit rpId localhost von 127.0.0.1 → SecurityError, kein Passkey angelegt'
      + (dialogShown ? ' (Hinweis: Bestätigungs-Dialog erscheint vor der rpId-Prüfung)' : ''));
  });
}

// ─── e. Abbrechen ────────────────────────────────────────────────────────────

async function scenarioCancel(ctx, log) {
  await session(ctx, ctx.addonDir, async ({ rp, browser }) => {
    const page = await openRp(browser, rp.origin);

    for (const how of ['enter', 'escape']) {
      const key = 'cancel-create-' + how;
      await ff.startInPage(page, key, "rp.register('alice')");
      await ff.cancelDialog(page, how);
      const result = await ff.resultInPage(page, key);
      expect(result.error && result.error.name === 'NotAllowedError', `create() nach Abbrechen (${how})`, result);
      log(`create(): Abbrechen per ${how === 'enter' ? 'Enter auf "Abbrechen"' : 'Escape'} → NotAllowedError`);
    }
    const empty = await ff.readPasskeys(browser);
    expect(empty.passkeys.length === 0, 'Abgebrochene Registrierung hat einen Passkey gespeichert', empty);

    await register(page, 'alice');
    for (const how of ['enter', 'escape']) {
      const key = 'cancel-get-' + how;
      await ff.startInPage(page, key, 'rp.login()');
      await ff.cancelDialog(page, how);
      const result = await ff.resultInPage(page, key);
      expect(result.error && result.error.name === 'NotAllowedError', `get() nach Abbrechen (${how})`, result);
    }
    const stored = await ff.readPasskeys(browser);
    expect(stored.passkeys.length === 1 && stored.passkeys[0].counter === 0,
      'Abgebrochene Anmeldung hat den Zähler verändert', stored);
    expect(!rp.state.log.some(e => e.endpoint === 'login'), 'Server hat eine Anmeldung bekommen', rp.state.log);
    log('get(): Abbrechen per Enter und Escape → NotAllowedError, Zähler unverändert');
  });
}

// ─── f. Migration von jeder veröffentlichten Version ─────────────────────────

async function scenarioMigration(ctx, log, tag) {
  const oldDir = ff.exportTag(ctx.repo, tag, ff.tempDir(`lpm-${tag}-`));
  try {
    await session(ctx, oldDir, async ({ rp, browser }) => {
      const page = await openRp(browser, rp.origin);
      const old = await ff.readPasskeys(browser);
      expect(old.version === tag.replace(/^v/, ''), `Installierte Version ist ${old.version}, nicht ${tag}`);

      // Zustand mit der alten Version anlegen: zwei Passkeys, einer benutzt,
      // einer über das Popup gelöscht
      const alice = await register(page, 'alice');
      const bob = await register(page, 'bob');
      const used = await login(page);
      expect(used.credentialId === alice.credentialId, 'Alte Version meldet mit falschem Passkey an', used);
      await ff.deleteViaPopup(browser, 'bob');
      const before = await ff.readPasskeys(browser);
      expect(before.passkeys.length === 1 && before.passkeys[0].credentialId === alice.credentialId,
        'Löschen in der alten Version hat nicht geklappt', before);
      log(`${tag}: 2 Passkeys angelegt, 1 Anmeldung (Zähler ${used.verification.newCounter}), `
        + `bob über das Popup gelöscht; storage.local: ${before.storageKeys.join(', ')}`);

      // Update an Ort und Stelle: gleiche Add-on-ID, temporär aus dem Ordner
      // des zu testenden Add-ons. Firefox behandelt das als Update.
      await ff.installAddon(browser, ctx.addonDir);
      const installed = await ff.readInstalledFile(browser, 'content-script.js');
      expect(installed === fs.readFileSync(ctx.addonDir + '/content-script.js', 'utf8'),
        'Nach dem Update läuft noch der alte Code');
      const after = await ff.readPasskeys(browser);
      log(`Update auf ${after.version} (Code des zu testenden Add-ons aktiv)`);

      expect(after.passkeys.length === 1, 'Passkey-Liste nach dem Update verändert', { before, after });
      const pk = after.passkeys[0];
      expect(pk.credentialId === alice.credentialId && pk.userName === 'alice' && pk.rpId === 'localhost'
        && pk.counter === before.passkeys[0].counter, 'Passkey nach dem Update verändert', { before, after });
      expect(!after.passkeys.some(p => p.credentialId === bob.credentialId), 'Gelöschter Passkey ist zurück', after);
      expect(after.shown.length === 1 && after.shown[0].user === 'alice' && after.shown[0].rpId === 'localhost',
        'Popup zeigt nach dem Update nicht den alten Passkey', after.shown);
      log('Passkey-Liste im Popup intakt, gelöschter Passkey bleibt gelöscht');

      // Neue Seite, damit das Content-Script der neuen Version läuft
      const fresh = await openRp(browser, rp.origin);
      const signIn = await login(fresh);
      expect(signIn.credentialId === alice.credentialId, 'Anmeldung nach dem Update mit anderem Passkey', signIn);
      expect(signIn.verification.previousCounter === used.verification.newCounter
        && signIn.verification.newCounter > signIn.verification.previousCounter,
      'Zähler läuft nach dem Update nicht weiter', signIn.verification);
      log(`Anmeldung mit dem alten Passkey vom Server geprüft, Zähler `
        + `${signIn.verification.previousCounter} → ${signIn.verification.newCounter}`);
    });
  } finally {
    fs.rmSync(oldDir, { recursive: true, force: true });
  }
}

function scenarios(ctx) {
  const list = [
    { name: 'a. Registrieren und Anmelden', run: scenarioRegisterLogin },
    { name: 'b. Feature-Erkennung und toJSON()', run: scenarioFeatures },
    { name: 'c. Seite kann den Dialog nicht bestätigen', run: scenarioScriptedConfirm },
    { name: 'd. Fremde Seite bekommt keine Passkeys von localhost', run: scenarioForeignOrigin },
    { name: 'e. Abbrechen liefert NotAllowedError', run: scenarioCancel },
  ];
  for (const tag of ff.versionTags(ctx.repo)) {
    list.push({ name: `f. Migration ${tag} → zu testendes Add-on`, run: (c, log) => scenarioMigration(c, log, tag) });
  }
  // Master-Passwort (ab 1.3), überspringt sich selbst bei älteren Ständen
  list.push(...require('./vault-scenarios').vaultScenarios(ctx));
  return list;
}

module.exports = {
  scenarios, Failure, Skip, UNTAGGED_NOTE,
  expect, session, openRp, register, login, registrations, watchForDialog,
};
