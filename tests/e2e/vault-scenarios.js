// Szenarien zum Master-Passwort (Tresor, ab 1.3). Ohne unlock/unlock.html im
// zu testenden Add-on werden sie mit Hinweis übersprungen.
//
// Neustart: Temporäre Add-ons entfernt Firefox beim Beenden, und eine
// Release-Version von Firefox installiert unsignierte Add-ons nicht dauerhaft.
// Ein Neustart von Firefox mit demselben Profil verliert also das Add-on.
// Stattdessen startet der Test das Add-on mit runtime.reload() neu: Die
// Hintergrund-Seite beginnt wie beim Start von Firefox von vorn (Schlüssel
// nicht mehr im Speicher), storage.local bleibt.
//
// Durchgereichte Anfragen ("passthrough"): Die Testseite gibt get() ein
// AbortSignal mit, das nach kurzer Zeit auslöst. Nur der native WebAuthn-
// Ablauf von Firefox beachtet das Signal, das Add-on ignoriert es. Ein
// AbortError zeigt also, dass die Anfrage an Firefox ging und das Add-on
// nichts signiert hat.

const fs = require('fs');
const path = require('path');
const ff = require('./lib/firefox');
const {
  Skip, expect, session, openRp, register, login, watchForDialog,
} = require('./scenarios');

const PASSWORD = 'e2e-master-pw-1';
const PASSWORD2 = 'e2e-master-pw-2';
const SENSITIVE_KEYS = ['passkeys', 'deletedPasskeys', 'syncSettings', 'syncState', 'fxSyncSettings', 'fxSyncState'];
const ABORT_MS = 2000;

function requireVault(ctx) {
  if (!fs.existsSync(path.join(ctx.addonDir, 'unlock', 'unlock.html'))) {
    throw new Skip('Add-on hat kein Master-Passwort (unlock/unlock.html fehlt)');
  }
}

// ─── Hilfen ───────────────────────────────────────────────────────────────────

/** Ganzer Inhalt von storage.local, gelesen in einer Seite des Add-ons. */
function storageDump(browser) {
  return ff.extEval(browser, () => browser.storage.local.get(null));
}

function vaultStatus(browser) {
  return ff.extEval(browser, () => browser.runtime.sendMessage({ action: 'vault-status' }));
}

async function expectMode(browser, mode, message) {
  const status = await vaultStatus(browser);
  expect(status.mode === mode, message || `Tresor sollte ${mode} sein`, status);
  return status;
}

/** Sensible Schlüssel dürfen neben dem Tresor nicht im Klartext liegen. */
function expectNoPlainKeys(dump, secrets) {
  const plain = SENSITIVE_KEYS.filter(key => key in dump);
  expect(dump.vault, 'storage.local hat keinen Tresor', Object.keys(dump));
  expect(plain.length === 0, 'Sensible Schlüssel im Klartext neben dem Tresor', plain);
  const text = JSON.stringify(dump);
  const leaked = (secrets || []).filter(secret => secret && text.includes(secret));
  expect(leaked.length === 0, 'Geheimnis im Klartext in storage.local', leaked);
}

async function waitVisible(page, selector, timeout = 20000) {
  await page.waitForFunction(sel => {
    const node = document.querySelector(sel);
    return node && !node.closest('.hidden');
  }, { timeout, polling: 50 }, selector);
}

async function isVisible(page, selector) {
  return page.evaluate(sel => {
    const node = document.querySelector(sel);
    return !!node && !node.closest('.hidden');
  }, selector);
}

/** Wartet, bis der Tresor im Hintergrund den Zustand hat (aus einer Add-on-Seite). */
async function waitModeIn(page, mode, timeout = 30000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const status = await page.evaluate(() => browser.runtime.sendMessage({ action: 'vault-status' }));
    if (status.mode === mode) return status;
    if (Date.now() > deadline) throw new Error(`Tresor wird nicht ${mode}: ${JSON.stringify(status)}`);
    await ff.sleep(100);
  }
}

async function vaultMessage(page) {
  return page.evaluate(() => {
    const el = document.getElementById('vault-status');
    return { text: el.textContent, kind: el.className };
  });
}

async function openSettings(browser) {
  const page = await ff.openExtPage(browser, 'backup/backup.html');
  await page.waitForFunction(() => document.getElementById('vault-state').textContent !== '', { timeout: 10000 });
  return page;
}

/** Passwort auf der Einstellungsseite setzen, mit echter Eingabe. */
async function setPasswordUI(browser, password = PASSWORD) {
  const page = await openSettings(browser);
  try {
    await waitVisible(page, '#vault-plain');
    await page.type('#vault-set-password', password);
    await page.type('#vault-set-confirm', password);
    await page.click('#vault-set-form button[type=submit]');
    await waitModeIn(page, 'unlocked');
    await waitVisible(page, '#vault-unlocked');
  } finally {
    await page.close();
  }
}

/** Entsperren auf der Einstellungsseite; liefert true, wenn es geklappt hat. */
async function unlockInSettings(page, password) {
  await waitVisible(page, '#vault-locked');
  // Feld und Meldung eines vorigen Versuchs leeren
  await page.evaluate(() => {
    document.getElementById('vault-unlock-password').value = '';
    document.getElementById('vault-status').className = 'status';
  });
  await page.type('#vault-unlock-password', password);
  await page.click('#vault-unlock-form button[type=submit]');
  await page.waitForFunction(() => {
    const el = document.getElementById('vault-status');
    return el.classList.contains('error') || !document.getElementById('vault-unlocked').classList.contains('hidden');
  }, { timeout: 30000, polling: 50 });
  return isVisible(page, '#vault-unlocked');
}

function lock(browser) {
  return ff.extEval(browser, () => browser.runtime.sendMessage({ action: 'vault-lock' }));
}

/** Startet get() mit AbortSignal; das Ergebnis liegt dann unter key. */
function startPassthroughLogin(page, key) {
  return ff.startInPage(page, key, `rp.login({ abortAfterMs: ${ABORT_MS} })`);
}

async function expectPassthrough(page, key, what) {
  const result = await ff.resultInPage(page, key, 20000);
  expect(result.error && result.error.name === 'AbortError',
    `${what}: Anfrage ging nicht an Firefox durch (kein AbortError)`, result);
  expect(!(await ff.dialogState(page)).present, `${what}: Dialog des Add-ons noch offen`);
  return result;
}

/** Im Sperr-Dialog der Seite "Entsperren" wählen und das Entsperr-Fenster holen. */
async function chooseUnlock(browser, page) {
  // Wie beim Bestätigen: Sperrzeit abwarten, Tab auf "Entsperren", Enter
  await ff.confirmDialog(page);
  const win = await ff.findExtPage(browser, '/unlock/unlock.html', 10000);
  expect(win, 'Entsperr-Fenster öffnet sich nicht');
  await win.waitForSelector('#password', { timeout: 10000 });
  return win;
}

async function waitClosed(browser, part, timeout = 10000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (!(await ff.findExtPage(browser, part, 0))) return true;
    await ff.sleep(100);
  }
  return false;
}

/** Gesperrt anmelden: Sperr-Dialog → Entsperren → Passwort → Bestätigen. */
async function lockedLogin(browser, page, password = PASSWORD, options = {}) {
  const key = 'locked-login-' + Math.random().toString(36).slice(2);
  await ff.startInPage(page, key, `rp.login(${JSON.stringify(options)})`);
  const win = await chooseUnlock(browser, page);
  await win.type('#password', password);
  await win.keyboard.press('Enter');
  expect(await waitClosed(browser, '/unlock/unlock.html', 30000), 'Entsperr-Fenster schließt sich nicht');
  await ff.confirmDialog(page);
  const result = await ff.resultInPage(page, key, 15000);
  expect(result.verification && result.verification.verified, 'Anmeldung nach dem Entsperren nicht bestätigt', result);
  return result;
}

/** Ein Passkey (alice) und gesetztes Passwort, wie es viele Szenarien brauchen. */
async function setupVault(browser, rp) {
  const page = await openRp(browser, rp.origin);
  const reg = await register(page, 'alice');
  await page.close();
  await setPasswordUI(browser);
  return reg;
}

// ─── g. Passwort setzen ──────────────────────────────────────────────────────

async function scenarioSetPassword(ctx, log) {
  requireVault(ctx);
  await session(ctx, ctx.addonDir, async ({ rp, browser }) => {
    const page = await openRp(browser, rp.origin);
    const reg = await register(page, 'alice');
    const plain = await storageDump(browser);
    expect(Array.isArray(plain.passkeys) && plain.passkeys.length === 1, 'Ohne Passwort kein Passkey im Klartext', Object.keys(plain));
    const pk = plain.passkeys[0];
    const secrets = [pk.privateKeyJwk.d, pk.credentialId, pk.rpId, pk.userName, pk.userId];
    log('Ohne Passwort: Passkey im Klartext in storage.local (wie 1.2.x)');

    await setPasswordUI(browser);
    const dump = await storageDump(browser);
    expectNoPlainKeys(dump, secrets);
    log(`Passwort über die Einstellungsseite gesetzt; storage.local: ${Object.keys(dump).sort().join(', ')}`);
    log('Kein privater Schlüssel (d), keine Credential-ID, rpId, Nutzername oder userId im Klartext');

    // Entsperrt geht die Anmeldung wie gewohnt, ohne Nachfrage
    const fresh = await openRp(browser, rp.origin);
    const auth = await login(fresh);
    expect(auth.credentialId === reg.credentialId, 'Anmeldung mit anderem Passkey', auth);
    expectNoPlainKeys(await storageDump(browser), secrets);
    log('Entsperrt: Anmeldung vom Server geprüft, Speicher danach weiter verschlüsselt');
  });
}

// ─── h. Gesperrt anmelden über die Seite ─────────────────────────────────────

async function scenarioLockedSignIn(ctx, log) {
  requireVault(ctx);
  await session(ctx, ctx.addonDir, async ({ rp, browser }) => {
    // Gegenprobe: Ohne Passkey reicht das Add-on durch, die Seite sieht AbortError
    const base = await openRp(browser, rp.origin);
    await startPassthroughLogin(base, 'base');
    await expectPassthrough(base, 'base', 'Ohne Passkey');
    await base.close();
    log('Gegenprobe: durchgereichte Anfrage endet mit AbortError (nur Firefox beachtet das Signal)');

    const reg = await setupVault(browser, rp);
    await ff.reloadAddon(browser);
    await expectMode(browser, 'locked', 'Nach dem Neustart des Add-ons nicht gesperrt');
    log('Passwort gesetzt, Add-on neu gestartet → gesperrt');

    const page = await openRp(browser, rp.origin);
    for (const how of ['enter', 'escape']) {
      const key = 'other-' + how;
      await startPassthroughLogin(page, key);
      await ff.cancelDialog(page, how);
      await expectPassthrough(page, key, `"Andere Methode" (${how})`);
    }
    log('Sperr-Dialog: "Andere Methode verwenden" (Enter) und Escape → an Firefox durchgereicht');

    for (const how of ['button', 'escape']) {
      const key = 'window-' + how;
      await startPassthroughLogin(page, key);
      const win = await chooseUnlock(browser, page);
      if (how === 'button') await win.click('#cancel');
      else await win.keyboard.press('Escape');
      expect(await waitClosed(browser, '/unlock/unlock.html'), `Entsperr-Fenster bleibt nach ${how} offen`);
      await expectPassthrough(page, key, `Entsperr-Fenster abgebrochen (${how})`);
      await expectMode(browser, 'locked');
    }
    log('Entsperr-Fenster: "Abbrechen" und Escape → Fenster zu, durchgereicht, weiter gesperrt');
    expect(!rp.state.log.some(e => e.endpoint === 'login'), 'Server hat eine Anmeldung bekommen', rp.state.log);

    const auth = await lockedLogin(browser, page);
    expect(auth.credentialId === reg.credentialId, 'Anmeldung mit anderem Passkey', auth);
    await expectMode(browser, 'unlocked');
    log(`Entsperren → Passwort → Fenster schließt → Bestätigen → Server prüft (Zähler `
      + `${auth.verification.previousCounter} → ${auth.verification.newCounter})`);
  });
}

// ─── i. Falsches Passwort im Entsperr-Fenster ────────────────────────────────

async function scenarioWrongPassword(ctx, log) {
  requireVault(ctx);
  await session(ctx, ctx.addonDir, async ({ rp, browser }) => {
    await setupVault(browser, rp);
    await lock(browser);
    const page = await openRp(browser, rp.origin);
    await ff.startInPage(page, 'wrong', 'rp.login()');
    const win = await chooseUnlock(browser, page);
    await win.type('#password', 'falsches-passwort');
    await win.keyboard.press('Enter');
    await waitVisible(win, '#error', 30000);
    const error = await win.evaluate(() => document.getElementById('error').textContent);
    expect(error.trim() !== '', 'Keine Fehlermeldung bei falschem Passwort');
    const status = await win.evaluate(() => browser.runtime.sendMessage({ action: 'vault-status' }));
    expect(status.mode === 'locked', 'Falsches Passwort hat entsperrt', status);
    expect(!win.isClosed() && await ff.findExtPage(browser, '/unlock/unlock.html', 0), 'Fenster hat sich geschlossen');
    expect(await ff.pendingInPage(page, 'wrong'), 'Anfrage nach falschem Passwort beendet');
    log(`Falsches Passwort: Meldung "${error.trim()}", Fenster bleibt offen, weiter gesperrt`);

    // Das Feld ist nach dem Fehler markiert, Tippen ersetzt den Inhalt
    await win.type('#password', PASSWORD);
    await win.keyboard.press('Enter');
    expect(await waitClosed(browser, '/unlock/unlock.html', 30000), 'Entsperr-Fenster schließt sich nicht');
    await ff.confirmDialog(page);
    const result = await ff.resultInPage(page, 'wrong');
    expect(result.verification && result.verification.verified, 'Anmeldung nach richtigem Passwort', result);
    log('Danach richtiges Passwort → Anmeldung vom Server geprüft');
  });
}

// ─── j. Popup ────────────────────────────────────────────────────────────────

async function scenarioPopup(ctx, log) {
  requireVault(ctx);
  await session(ctx, ctx.addonDir, async ({ rp, browser }) => {
    await setupVault(browser, rp);
    await lock(browser);
    const popup = await ff.openPopup(browser);
    try {
      await waitVisible(popup, '#locked');
      expect(!(await isVisible(popup, '#list')), 'Gesperrt zeigt das Popup die Liste');
      log('Gesperrt: Popup zeigt das Passwort-Formular statt der Liste');

      await popup.type('#unlock-password', 'falsches-passwort');
      await popup.click('#btn-unlock');
      await waitVisible(popup, '#unlock-error', 30000);
      expect(await isVisible(popup, '#locked'), 'Falsches Passwort hat das Formular geschlossen');
      log('Falsches Passwort: Fehlermeldung, bleibt gesperrt');

      await popup.type('#unlock-password', PASSWORD);
      await popup.click('#btn-unlock');
      await waitVisible(popup, '#list', 30000);
      const items = await popup.evaluate(() => [...document.querySelectorAll('#list .item-user')].map(e => e.textContent));
      expect(items.length === 1 && items[0] === 'alice', 'Liste nach dem Entsperren falsch', items);
      expect(await isVisible(popup, '#btn-lock'), 'Knopf "Sperren" fehlt');
      log('Entsperrt: Liste mit dem Passkey, Knopf "Sperren" sichtbar');

      await popup.click('#btn-lock');
      await waitVisible(popup, '#locked');
      await expectMode(browser, 'locked', '"Sperren" im Popup sperrt nicht');
      log('"Sperren" → Formular wieder da, Tresor gesperrt');
    } finally {
      await popup.close();
    }
  });
}

// ─── k. Automatisch sperren ──────────────────────────────────────────────────

async function scenarioAutoLock(ctx, log) {
  requireVault(ctx);
  await session(ctx, ctx.addonDir, async ({ rp, browser }) => {
    await setupVault(browser, rp);
    let page = await openSettings(browser);
    await waitVisible(page, '#vault-unlocked');
    const initial = await page.$eval('#vault-autolock', el => el.value);
    await page.select('#vault-autolock', '5');
    await page.waitForFunction(() => document.getElementById('vault-status').classList.contains('ok'), { timeout: 10000 });
    const dump = await storageDump(browser);
    expect(dump.lockSettings && dump.lockSettings.autoLockMinutes === 5, 'Auto-Lock nicht gespeichert', dump.lockSettings);
    await page.close();

    page = await openSettings(browser);
    expect(await page.$eval('#vault-autolock', el => el.value) === '5', 'Auswahl nach Neuladen nicht 5');
    await page.close();
    await ff.reloadAddon(browser);
    const status = await expectMode(browser, 'locked');
    expect(status.autoLockMinutes === 5, 'Auto-Lock nach Neustart des Add-ons verloren', status);
    log(`Auto-Lock ${initial} → 5 min gespeichert, bleibt nach Neuladen und Neustart des Add-ons`);

    page = await openSettings(browser);
    expect(await unlockInSettings(page, PASSWORD), 'Entsperren auf der Einstellungsseite fehlgeschlagen');
    await page.click('#vault-lock-now');
    await waitVisible(page, '#vault-locked');
    await expectMode(browser, 'locked', '"Jetzt sperren" sperrt nicht');
    await page.close();
    log('"Jetzt sperren" sperrt sofort');
    log('Ablauf des Timers selbst nicht abgewartet (5 min), das prüft tests/vault.test.js mit falschen Timern');
  });
}

// ─── l. Passwort ändern und entfernen ────────────────────────────────────────

async function scenarioChangeRemove(ctx, log) {
  requireVault(ctx);
  await session(ctx, ctx.addonDir, async ({ rp, browser }) => {
    const reg = await setupVault(browser, rp);
    const page = await openSettings(browser);
    await waitVisible(page, '#vault-unlocked');
    await page.type('#vault-change-current', PASSWORD);
    await page.type('#vault-change-new', PASSWORD2);
    await page.type('#vault-change-confirm', PASSWORD2);
    await page.click('#vault-change-form button[type=submit]');
    await page.waitForFunction(() => /ok|error/.test(document.getElementById('vault-status').className), { timeout: 30000 });
    const changed = await vaultMessage(page);
    expect(changed.kind.includes('ok'), 'Passwort ändern fehlgeschlagen', changed);
    log('Passwort über die Einstellungsseite geändert');

    await page.click('#vault-lock-now');
    expect(!(await unlockInSettings(page, PASSWORD)), 'Altes Passwort entsperrt noch');
    expect(await unlockInSettings(page, PASSWORD2), 'Neues Passwort entsperrt nicht');
    log('Gesperrt: altes Passwort abgelehnt, neues entsperrt');

    await page.type('#vault-remove-current', 'falsches-passwort');
    await page.click('#vault-remove-form button[type=submit]');
    await page.waitForFunction(() => document.getElementById('vault-status').classList.contains('error'), { timeout: 30000 });
    await expectMode(browser, 'unlocked', 'Falsches Passwort hat das Passwort entfernt');
    await page.$eval('#vault-remove-current', el => { el.value = ''; });
    await page.type('#vault-remove-current', PASSWORD2);
    await page.click('#vault-remove-form button[type=submit]');
    await waitModeIn(page, 'plain');
    await page.close();
    const dump = await storageDump(browser);
    expect(!dump.vault, 'Tresor nach dem Entfernen noch da', Object.keys(dump));
    expect(Array.isArray(dump.passkeys) && dump.passkeys.length === 1
      && dump.passkeys[0].credentialId === reg.credentialId, 'Passkey nach dem Entfernen nicht im Klartext', Object.keys(dump));
    log(`Passwort entfernt (falsches Passwort vorher abgelehnt); storage.local: ${Object.keys(dump).sort().join(', ')}`);

    const rpPage = await openRp(browser, rp.origin);
    const auth = await login(rpPage);
    expect(auth.credentialId === reg.credentialId, 'Anmeldung mit anderem Passkey', auth);
    log('Anmeldung ohne Entsperren vom Server geprüft');
  });
}

// ─── m. Zurücksetzen ─────────────────────────────────────────────────────────

async function scenarioReset(ctx, log) {
  requireVault(ctx);
  await session(ctx, ctx.addonDir, async ({ rp, browser }) => {
    await setupVault(browser, rp);
    await lock(browser);
    const page = await openSettings(browser);
    await waitVisible(page, '#vault-locked');
    await page.click('#vault-reset-start');
    await waitVisible(page, '#vault-reset-confirm');
    await page.click('#vault-reset-cancel');
    await page.waitForFunction(() => document.getElementById('vault-reset-confirm').classList.contains('hidden'));
    await expectMode(browser, 'locked', 'Abbrechen beim Zurücksetzen hat etwas verändert');
    log('"Passwort vergessen? Zurücksetzen" → Abbrechen: bleibt gesperrt');

    await page.click('#vault-reset-start');
    await waitVisible(page, '#vault-reset-confirm');
    await page.click('#vault-reset-do');
    await waitModeIn(page, 'plain');
    await page.close();
    const dump = await storageDump(browser);
    expect(!dump.vault, 'Tresor nach dem Zurücksetzen noch da', Object.keys(dump));
    expect(!dump.passkeys || dump.passkeys.length === 0, 'Passkeys nach dem Zurücksetzen noch da', dump.passkeys);
    const listed = await ff.readPasskeys(browser);
    expect(listed.passkeys.length === 0 && listed.shown.length === 0, 'Popup zeigt nach dem Zurücksetzen Passkeys', listed);
    log(`Zurücksetzen bestätigt → ohne Passwort, leer; storage.local: ${Object.keys(dump).sort().join(', ') || '(leer)'}`);

    const rpPage = await openRp(browser, rp.origin);
    await startPassthroughLogin(rpPage, 'after-reset');
    await expectPassthrough(rpPage, 'after-reset', 'Nach dem Zurücksetzen');
    log('Anmeldung danach: kein Passkey, an Firefox durchgereicht');
  });
}

// ─── n. Sync-Felder beim Sperren leeren ──────────────────────────────────────

async function scenarioSyncFields(ctx, log) {
  requireVault(ctx);
  await session(ctx, ctx.addonDir, async ({ rp, browser }) => {
    await setupVault(browser, rp);
    const server = 'http://127.0.0.1:9';
    const user = 'e2e-sync-user';
    let page = await openSettings(browser);
    await waitVisible(page, '#vault-unlocked');
    await page.type('#sync-server', server);
    await page.type('#sync-username', user);
    await page.type('#sync-app-password', 'e2e-app-password');
    await page.type('#sync-password', 'e2e-sync-password');
    await page.click('#sync-form button[type=submit]');
    // Der Server ist nicht erreichbar, gespeichert wird trotzdem
    await waitVisible(page, '#sync-disable', 30000);
    await page.close();

    page = await openSettings(browser);
    await page.waitForFunction(v => document.getElementById('sync-server').value === v, { timeout: 10000 }, server);
    log('Dummy-Nextcloud-Einstellungen gespeichert (Server nicht erreichbar)');
    expectNoPlainKeys(await storageDump(browser), [user, 'e2e-app-password', 'e2e-sync-password', '127.0.0.1:9']);
    log('Zugangsdaten liegen nur verschlüsselt in storage.local');

    await page.click('#vault-lock-now');
    await waitVisible(page, '#vault-locked');
    const fields = () => page.evaluate(() => ['sync-server', 'sync-username', 'sync-app-password', 'sync-folder', 'sync-password']
      .map(id => ({ id, value: document.getElementById(id).value, disabled: document.getElementById(id).disabled })));
    let state = await fields();
    expect(state.every(f => f.value === '' && f.disabled), 'Sync-Felder nach "Jetzt sperren" nicht geleert', state);
    await page.close();
    page = await openSettings(browser);
    await waitVisible(page, '#vault-locked');
    state = await fields();
    expect(state.every(f => f.value === '' && f.disabled), 'Sync-Felder gesperrt nach Neuladen nicht leer', state);
    log('Nach "Jetzt sperren" und nach Neuladen: Sync-Felder leer und gesperrt');

    expect(await unlockInSettings(page, PASSWORD), 'Entsperren fehlgeschlagen');
    await page.waitForFunction(v => document.getElementById('sync-server').value === v, { timeout: 10000 }, server);
    await page.close();
    log('Nach dem Entsperren sind die Einstellungen wieder da');
  });
}

// ─── o. Migration 1.2.5 → Tresor ─────────────────────────────────────────────

async function scenarioVaultMigration(ctx, log) {
  requireVault(ctx);
  const tag = ff.versionTags(ctx.repo).pop();
  const oldDir = ff.exportTag(ctx.repo, tag, ff.tempDir(`lpm-${tag}-`));
  try {
    await session(ctx, oldDir, async ({ rp, browser }) => {
      const page = await openRp(browser, rp.origin);
      const reg = await register(page, 'alice');
      const first = await login(page);
      log(`${tag}: Passkey angelegt, Anmeldung (Zähler ${first.verification.newCounter})`);

      await ff.installAddon(browser, ctx.addonDir);
      await expectMode(browser, 'plain', 'Nach dem Update nicht im Klartext-Modus');
      const plainPage = await openRp(browser, rp.origin);
      const second = await login(plainPage);
      expect(second.credentialId === reg.credentialId, 'Anmeldung mit anderem Passkey', second);
      await plainPage.close();
      log(`Update auf das zu testende Add-on: Anmeldung ohne Passwort (Zähler ${second.verification.newCounter})`);

      const pk = (await storageDump(browser)).passkeys[0];
      await setPasswordUI(browser);
      await ff.reloadAddon(browser);
      await expectMode(browser, 'locked', 'Nach dem Neustart des Add-ons nicht gesperrt');
      expectNoPlainKeys(await storageDump(browser), [pk.privateKeyJwk.d, pk.credentialId]);
      log('Passwort gesetzt, Add-on neu gestartet → gesperrt, nichts im Klartext');

      const lockedPage = await openRp(browser, rp.origin);
      const third = await lockedLogin(browser, lockedPage);
      expect(third.credentialId === reg.credentialId
        && third.verification.previousCounter === second.verification.newCounter,
      'Alter Passkey oder Zähler nach dem Entsperren falsch', third.verification);
      log(`Entsperren über das Fenster → Anmeldung mit dem Passkey aus ${tag} vom Server geprüft `
        + `(Zähler ${third.verification.previousCounter} → ${third.verification.newCounter})`);
    });
  } finally {
    fs.rmSync(oldDir, { recursive: true, force: true });
  }
}

// ─── p. Downgrade und wieder Upgrade ─────────────────────────────────────────

async function scenarioDowngrade(ctx, log) {
  requireVault(ctx);
  const tag = ff.versionTags(ctx.repo).pop();
  const oldDir = ff.exportTag(ctx.repo, tag, ff.tempDir(`lpm-${tag}-`));
  try {
    await session(ctx, ctx.addonDir, async ({ rp, browser }) => {
      let page = await openRp(browser, rp.origin);
      const a = await register(page, 'anna');
      await page.close();
      await setPasswordUI(browser);
      log('Zu testendes Add-on: Passkey A, Passwort gesetzt');

      await ff.installAddon(browser, oldDir);
      const old = await ff.readPasskeys(browser);
      expect(old.version === tag.replace(/^v/, ''), `Downgrade: läuft ${old.version}`, old);
      expect(old.passkeys.length === 0 && old.shown.length === 0, `${tag} zeigt Passkeys aus dem Tresor`, old);
      page = await openRp(browser, rp.origin);
      const b = await register(page, 'ben');
      await page.close();
      log(`Downgrade auf ${tag}: zeigt keine Passkeys; Passkey B dort angelegt`);

      await ff.installAddon(browser, ctx.addonDir);
      await expectMode(browser, 'locked', 'Nach dem Upgrade nicht gesperrt');
      const popup = await ff.openPopup(browser);
      await waitVisible(popup, '#locked');
      await popup.type('#unlock-password', PASSWORD);
      await popup.click('#btn-unlock');
      await waitVisible(popup, '#list', 30000);
      const users = await popup.evaluate(() => [...document.querySelectorAll('#list .item-user')].map(e => e.textContent).sort());
      await popup.close();
      expect(users.join() === 'anna,ben', 'Popup zeigt nach dem Upgrade nicht A und B', users);
      log('Upgrade zurück, im Popup entsperrt: Liste zeigt A und B');

      for (const [name, reg] of [['A', a], ['B', b]]) {
        page = await openRp(browser, rp.origin);
        const auth = await login(page, { allowCredentialIds: [reg.credentialId] });
        expect(auth.credentialId === reg.credentialId, `Anmeldung mit ${name} nutzt anderen Passkey`, auth);
        await page.close();
      }
      log('Anmeldung mit A und mit B vom Server geprüft');

      expectNoPlainKeys(await storageDump(browser), [a.credentialId, b.credentialId]);
      log('storage.local danach ohne sensible Schlüssel im Klartext');
    });
  } finally {
    fs.rmSync(oldDir, { recursive: true, force: true });
  }
}

// ─── q. Fremdes iframe bei gesperrtem Tresor ─────────────────────────────────

async function scenarioIframe(ctx, log) {
  requireVault(ctx);
  await session(ctx, ctx.addonDir, async ({ rp, browser }) => {
    await setupVault(browser, rp);
    await lock(browser);

    let top = `http://evil.localhost:${rp.port}`;
    const probe = await browser.newPage();
    if (!(await probe.goto(top + '/', { timeout: 5000 }).then(() => true, () => false))) top = rp.foreignOrigin;
    await probe.close();

    const page = await browser.newPage();
    await page.goto(`${top}/frame?src=${encodeURIComponent(rp.origin + '/')}`);
    const frame = await waitForFrame(page, rp.origin);
    await frame.waitForFunction(() => window.rp, { timeout: 10000 });
    await page.evaluate(watchForDialog);
    await frame.evaluate(watchForDialog);
    await startPassthroughLogin(frame, 'iframe');
    // Hängt die Anfrage an einem Dialog, schlägt unten die Dialog-Prüfung an
    const result = await ff.resultInPage(frame, 'iframe', 20000)
      .catch(() => ({ error: { name: 'E2E-Timeout', message: 'keine Antwort in 20 s' } }));
    const seen = { top: await page.evaluate(() => window.__dialogSeen), frame: await frame.evaluate(() => window.__dialogSeen) };
    expect(!seen.top && !seen.frame, 'Dialog des Add-ons im fremden iframe erschienen', seen);
    expect(result.error && result.error.name === 'AbortError', 'iframe-Anfrage ging nicht an Firefox durch', result);
    expect(!rp.state.log.some(e => e.endpoint === 'login'), 'Server hat eine Anmeldung bekommen', rp.state.log);
    await expectMode(browser, 'locked');
    log(`iframe (localhost) in ${top}: kein Sperr-Dialog, an Firefox durchgereicht`);
    await page.close();

    const same = await openRp(browser, rp.origin);
    await startPassthroughLogin(same, 'top');
    const info = await ff.waitForDialog(same);
    expect(info.present, 'Oberste Seite bekommt keinen Sperr-Dialog');
    await ff.cancelDialog(same, 'escape');
    await expectPassthrough(same, 'top', 'Oberste Seite, Escape');
    log('Oberste Seite auf localhost: Sperr-Dialog erscheint');
  });
}

async function waitForFrame(page, origin, timeout = 10000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const frame = page.frames().find(f => f !== page.mainFrame() && f.url().startsWith(origin));
    if (frame) return frame;
    if (Date.now() > deadline) throw new Error('iframe lädt nicht');
    await ff.sleep(100);
  }
}

function vaultScenarios() {
  return [
    { name: 'g. Master-Passwort setzen, Speicher verschlüsselt', run: scenarioSetPassword },
    { name: 'h. Gesperrt anmelden über die Seite', run: scenarioLockedSignIn },
    { name: 'i. Falsches Passwort im Entsperr-Fenster', run: scenarioWrongPassword },
    { name: 'j. Popup: entsperren und sperren', run: scenarioPopup },
    { name: 'k. Auto-Lock-Einstellung und "Jetzt sperren"', run: scenarioAutoLock },
    { name: 'l. Passwort ändern und entfernen', run: scenarioChangeRemove },
    { name: 'm. Zurücksetzen bei vergessenem Passwort', run: scenarioReset },
    { name: 'n. Sync-Felder beim Sperren geleert', run: scenarioSyncFields },
    { name: 'o. Migration letzte Version → Passwort → gesperrt anmelden', run: scenarioVaultMigration },
    { name: 'p. Downgrade und Upgrade mit Passwort', run: scenarioDowngrade },
    { name: 'q. Fremdes iframe bei gesperrtem Tresor', run: scenarioIframe },
  ];
}

module.exports = { vaultScenarios };
