// Vault-Test: Mit Master-Passwort liegt nichts Sensibles mehr im Klartext in
// storage.local, ohne Passwort bleibt alles wie bisher.
//
// Aufruf: node tests/vault.test.js

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

// Objekte aus dem vm-Kontext haben andere Prototypen, darum über JSON vergleichen
const same = (actual, expected) => assert.deepStrictEqual(JSON.parse(JSON.stringify(actual)), expected);

const ROOT = path.join(__dirname, '..');
const PASSWORD = 'passwort123';

function storageArea(data) {
  return {
    async get(keys) {
      if (keys === null) return structuredClone(data.value);
      const out = {};
      for (const key of [].concat(keys)) if (key in data.value) out[key] = structuredClone(data.value[key]);
      return out;
    },
    async set(items) { if (data.beforeSet) data.beforeSet(); Object.assign(data.value, structuredClone(items)); },
    async remove(keys) { for (const key of [].concat(keys)) delete data.value[key]; },
  };
}

// Startet backup-crypto.js und vault.js in einem eigenen Kontext mit falscher Uhr
function boot(local) {
  const clock = { now: 0, timers: new Map(), nextId: 1 };
  clock.advance = ms => {
    const target = clock.now + ms;
    for (;;) {
      const due = [...clock.timers].filter(([, t]) => t.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      clock.timers.delete(due[0]);
      clock.now = due[1].at;
      due[1].fn();
    }
    clock.now = target;
  };
  const ctx = vm.createContext({
    browser: { storage: { local: storageArea(local) } },
    crypto, TextEncoder, TextDecoder, btoa, atob, structuredClone,
    console: { log() {}, error() {} },
    setTimeout: (fn, ms) => { const id = clock.nextId++; clock.timers.set(id, { fn, at: clock.now + ms }); return id; },
    clearTimeout: id => { clock.timers.delete(id); },
  });
  const globalize = code => code.replace(/^const /gm, 'var ').replace(/^let /gm, 'var ');
  for (const file of ['lib/backup-crypto.js', 'lib/vault.js']) {
    vm.runInContext(globalize(fs.readFileSync(path.join(ROOT, file), 'utf8')), ctx, { filename: file });
  }
  return { Vault: vm.runInContext('Vault', ctx), clock };
}

// Startet alle Background-Skripte aus dem Manifest (wie Firefox) mit falscher Uhr
// und nachgebautem Browser. `send` ruft die Nachrichten-Listener auf.
function bootAll(local, sync = { value: {} }, { windows = true } = {}) {
  const clock = { now: 0, timers: new Map(), nextId: 1 };
  clock.advance = ms => {
    const target = clock.now + ms;
    for (;;) {
      const due = [...clock.timers].filter(([, t]) => t.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      clock.timers.delete(due[0]);
      clock.now = due[1].at;
      due[1].fn();
    }
    clock.now = target;
  };
  const listeners = { message: [], changed: [] };
  const intervals = [];
  const calls = { fetch: [], syncSet: 0, windowsCreate: [], windowsUpdate: [], tabsCreate: [], tabsUpdate: [] };
  const removed = { windows: [], tabs: [] };
  let nextWindowId = 100;
  const syncArea = storageArea(sync);
  const origSet = syncArea.set;
  syncArea.set = async items => { calls.syncSet++; return origSet(items); };
  const browser = {
    storage: { local: storageArea(local), sync: syncArea, onChanged: { addListener: fn => listeners.changed.push(fn) } },
    i18n: { getMessage: key => key },
    runtime: {
      onMessage: { addListener: fn => listeners.message.push(fn) },
      getURL: p => 'moz-extension://test/' + p,
    },
    tabs: {
      create: async props => { calls.tabsCreate.push(props); return { id: 200 + calls.tabsCreate.length, windowId: 1 }; },
      update: async (id, props) => { calls.tabsUpdate.push([id, props]); return {}; },
      remove: async () => {},
      onRemoved: { addListener: fn => removed.tabs.push(fn), removeListener: fn => { removed.tabs.splice(removed.tabs.indexOf(fn), 1); } },
    },
  };
  if (windows) {
    browser.windows = {
      create: async props => { calls.windowsCreate.push(props); return { id: nextWindowId++ }; },
      update: async (id, props) => { calls.windowsUpdate.push([id, props]); return {}; },
      remove: async () => {},
      onRemoved: { addListener: fn => removed.windows.push(fn), removeListener: fn => { removed.windows.splice(removed.windows.indexOf(fn), 1); } },
    };
  }
  const ctx = vm.createContext({
    browser, crypto, TextEncoder, TextDecoder, btoa, atob, DOMException, structuredClone,
    unescape, encodeURIComponent,
    console: { log() {}, error() {} },
    setTimeout: (fn, ms) => { const id = clock.nextId++; clock.timers.set(id, { fn, at: clock.now + ms }); return id; },
    clearTimeout: id => { clock.timers.delete(id); },
    setInterval: fn => { intervals.push(fn); return intervals.length; },
    fetch: async (url, init) => {
      calls.fetch.push(init.method + ' ' + url);
      const status = init.method === 'GET' ? 404 : 201;
      return { status, ok: status < 300, headers: { get: () => null }, json: async () => ({}) };
    },
  });
  const globalize = code => code
    .replace(/^const /gm, 'var ')
    .replace(/^let /gm, 'var ')
    .replace(/^class (\w+)/gm, 'var $1 = class $1');
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
  for (const file of manifest.background.scripts) {
    vm.runInContext(globalize(fs.readFileSync(path.join(ROOT, file), 'utf8')), ctx, { filename: file });
  }
  const send = (msg, url = 'moz-extension://test/popup/popup.html') => {
    for (const fn of listeners.message) {
      const out = fn(msg, { url });
      if (out !== undefined) return Promise.resolve(out).then(v => v && JSON.parse(JSON.stringify(v)));
    }
    return Promise.resolve(undefined);
  };
  return { ctx, Vault: vm.runInContext('Vault', ctx), clock, send, listeners, intervals, calls, removed };
}

// Wartet, bis eine Bedingung gilt (die Hintergrund-Skripte arbeiten asynchron)
async function waitFor(cond) {
  const end = Date.now() + 10000;
  while (!cond() && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(cond(), 'Bedingung wurde nicht erfüllt');
}

const createOptions = rpId => ({
  rp: { id: rpId },
  user: { id: { __buf: true, data: [1, 2, 3] }, name: 'user@' + rpId, displayName: 'User' },
  challenge: { __buf: true, data: [5, 6] },
});
const getOptions = rpId => ({ rpId, challenge: { __buf: true, data: [7, 8] } });
const webauthn = (action, rpId) => ({
  action, options: action === 'webauthn-create' ? createOptions(rpId) : getOptions(rpId),
  origin: 'https://' + rpId, hostname: rpId,
});

const sample = () => ({
  passkeys: [{ credentialId: 'cred-1', rpId: 'geheim-example.org', privateKey: { d: 'PRIVATE-D-VALUE' } }],
  deletedPasskeys: [{ credentialId: 'cred-0', deletedAt: 1 }],
  syncSettings: { url: 'https://cloud.geheim-server.de', password: 'sync-pw' },
  syncState: { etag: 'abc-etag' },
  fxSyncSettings: { enabled: true, secret: 'fx-secret' },
  fxSyncState: { last: 42 },
});

async function rejectsWith(promise, code) {
  try { await promise; } catch (err) { assert.strictEqual(err.code, code, 'Code ' + err.code); return; }
  assert.fail('hätte mit ' + code + ' abgelehnt werden müssen');
}

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

test('Ohne Passwort wird durchgereicht', async () => {
  const local = { value: {} };
  const { Vault } = boot(local);
  await Vault.ready;
  assert.strictEqual(Vault.status().mode, 'plain');
  await Vault.set({ passkeys: [{ credentialId: 'x' }] });
  assert.deepStrictEqual(local.value.passkeys, [{ credentialId: 'x' }]);
  same(await Vault.get('passkeys'), { passkeys: [{ credentialId: 'x' }] });
  await Vault.remove('passkeys');
  assert.deepStrictEqual(local.value, {});
  await assert.rejects(Vault.set({ andere: 1 }));
  await assert.rejects(Vault.get('andere'));
});

test('Passwort, Neustart, falsches Passwort, Entsperren', async () => {
  const local = { value: sample() };
  local.value.other = 'bleibt';
  const { Vault } = boot(local);
  await Vault.ready;
  await rejectsWith(Vault.setPassword('kurz'), 'password-short');
  assert.strictEqual(Vault.status().mode, 'plain');
  assert.ok(local.value.passkeys);

  const modes = [];
  Vault.addListener(mode => modes.push(mode));
  await Vault.setPassword(PASSWORD);
  assert.deepStrictEqual(modes, ['unlocked']);
  assert.deepStrictEqual(Object.keys(local.value).sort(), ['other', 'vault']);
  const raw = JSON.stringify(local.value);
  for (const secret of ['PRIVATE-D-VALUE', 'geheim-server', 'geheim-example', 'sync-pw', 'fx-secret', 'abc-etag']) {
    assert.ok(!raw.includes(secret), secret + ' liegt im Klartext');
  }
  same((await Vault.get('passkeys')).passkeys, sample().passkeys);

  // Neustart: gleicher Speicher, neuer Kontext
  const second = boot(local);
  await second.Vault.ready;
  assert.strictEqual(second.Vault.status().mode, 'locked');
  await rejectsWith(second.Vault.get('passkeys'), 'locked');
  await rejectsWith(second.Vault.set({ passkeys: [] }), 'locked');
  await rejectsWith(second.Vault.setPassword('neuespasswort1'), 'locked');
  await rejectsWith(second.Vault.unlock('falsch1234'), 'wrong-password');
  assert.strictEqual(second.Vault.status().mode, 'locked');
  await second.Vault.unlock(PASSWORD);
  assert.strictEqual(second.Vault.status().mode, 'unlocked');
  same(await second.Vault.get(['syncSettings', 'fxSyncState']),
    { syncSettings: sample().syncSettings, fxSyncState: sample().fxSyncState });

  // set/remove verschlüsseln neu mit frischem IV
  const iv1 = local.value.vault.cipher.iv;
  await second.Vault.set({ syncState: { etag: 'neu' } });
  assert.notStrictEqual(local.value.vault.cipher.iv, iv1);
  assert.ok(!JSON.stringify(local.value).includes('neu"'));
  await second.Vault.remove('syncState');
  same(await second.Vault.get('syncState'), {});

  // lock() verwirft Daten
  second.Vault.lock();
  assert.strictEqual(second.Vault.status().mode, 'locked');
  await rejectsWith(second.Vault.get('passkeys'), 'locked');
});

test('Ändern und Entfernen lehnen falsches Passwort ab', async () => {
  const local = { value: sample() };
  const { Vault } = boot(local);
  await Vault.ready;
  await Vault.setPassword(PASSWORD);
  const before = JSON.stringify(local.value);
  await rejectsWith(Vault.setPassword('neuespasswort1', 'falsch1234'), 'wrong-password');
  await rejectsWith(Vault.removePassword('falsch1234'), 'wrong-password');
  assert.strictEqual(JSON.stringify(local.value), before);
  assert.strictEqual(Vault.status().mode, 'unlocked');
});

test('Passwort ändern', async () => {
  const local = { value: sample() };
  const { Vault } = boot(local);
  await Vault.ready;
  await Vault.setPassword(PASSWORD);
  const salt = local.value.vault.kdf.salt;
  await Vault.setPassword('neuespasswort1', PASSWORD);
  assert.notStrictEqual(local.value.vault.kdf.salt, salt);
  assert.strictEqual(Vault.status().mode, 'unlocked');

  const second = boot(local);
  await second.Vault.ready;
  await rejectsWith(second.Vault.unlock(PASSWORD), 'wrong-password');
  await second.Vault.unlock('neuespasswort1');
  same((await second.Vault.get('passkeys')).passkeys, sample().passkeys);
});

test('Passwort entfernen', async () => {
  const local = { value: sample() };
  const { Vault } = boot(local);
  await Vault.ready;
  await Vault.setPassword(PASSWORD);
  Vault.lock();
  await Vault.removePassword(PASSWORD);
  assert.strictEqual(Vault.status().mode, 'plain');
  assert.deepStrictEqual(local.value, sample());
});

test('Reset aus gesperrtem Zustand', async () => {
  const local = { value: sample() };
  const { Vault } = boot(local);
  await Vault.ready;
  await Vault.setPassword(PASSWORD);
  const second = boot(local);
  await second.Vault.ready;
  await second.Vault.reset();
  assert.strictEqual(second.Vault.status().mode, 'plain');
  assert.deepStrictEqual(local.value, {});
  same(await second.Vault.get('passkeys'), {});
});

test('Auto-Lock mit falscher Uhr', async () => {
  const MIN = 60000;
  const local = { value: sample() };
  const { Vault, clock } = boot(local);
  await Vault.ready;
  assert.strictEqual(Vault.status().autoLockMinutes, 15);
  await Vault.setPassword(PASSWORD);
  await Vault.setAutoLock(5);
  assert.strictEqual(Vault.status().autoLockMinutes, 5);
  assert.deepStrictEqual(local.value.lockSettings, { autoLockMinutes: 5 });

  clock.advance(4 * MIN);
  assert.strictEqual(Vault.status().mode, 'unlocked');
  Vault.touch();
  clock.advance(4 * MIN);
  assert.strictEqual(Vault.status().mode, 'unlocked');
  clock.advance(1 * MIN);
  assert.strictEqual(Vault.status().mode, 'locked');

  // Einstellung überlebt den Neustart; 0 sperrt nie
  const second = boot(local);
  await second.Vault.ready;
  assert.strictEqual(second.Vault.status().autoLockMinutes, 5);
  await second.Vault.unlock(PASSWORD);
  await second.Vault.setAutoLock(0);
  second.clock.advance(24 * 60 * MIN);
  assert.strictEqual(second.Vault.status().mode, 'unlocked');
});

test('Übrig gebliebene Klartext-Schlüssel', async () => {
  const local = { value: sample() };
  const { Vault } = boot(local);
  await Vault.ready;
  same(await Vault.plainLeftovers(), {});
  await Vault.setPassword(PASSWORD);
  local.value.passkeys = [{ credentialId: 'alt' }];
  same(await Vault.plainLeftovers(), { passkeys: [{ credentialId: 'alt' }] });
  await Vault.clearPlainLeftovers();
  same(await Vault.plainLeftovers(), {});
  assert.deepStrictEqual(Object.keys(local.value).sort(), ['vault']);
});

// Wartet, bis ein gestarteter Vorgang in der PBKDF2-Ableitung steckt
const midDerive = () => new Promise(resolve => setImmediate(resolve));

test('Sperren während Passwortwechsel verliert keine Daten', async () => {
  const local = { value: sample() };
  const { Vault } = boot(local);
  await Vault.ready;
  await Vault.setPassword(PASSWORD);
  const before = JSON.stringify(local.value);
  const change = Vault.setPassword('neuespasswort1', PASSWORD);
  await midDerive();
  Vault.lock();
  await rejectsWith(change, 'locked');
  assert.strictEqual(JSON.stringify(local.value), before);
  assert.strictEqual(Vault.status().mode, 'locked');
  await Vault.unlock(PASSWORD);
  same(await Vault.get('passkeys'), { passkeys: sample().passkeys });
});

test('Sperren beim Schreiben des neuen Tresors bleibt gesperrt', async () => {
  const local = { value: sample() };
  const { Vault } = boot(local);
  await Vault.ready;
  await Vault.setPassword(PASSWORD);
  local.beforeSet = () => { local.beforeSet = null; Vault.lock(); };
  await Vault.setPassword('neuespasswort1', PASSWORD);
  assert.strictEqual(Vault.status().mode, 'locked');
  await rejectsWith(Vault.get('passkeys'), 'locked');
  await Vault.unlock('neuespasswort1');
  same(await Vault.get('passkeys'), { passkeys: sample().passkeys });
});

test('Sperren während set lässt keine Daten im Speicher', async () => {
  const local = { value: sample() };
  const { Vault } = boot(local);
  await Vault.ready;
  await Vault.setPassword(PASSWORD);
  local.beforeSet = () => { local.beforeSet = null; Vault.lock(); };
  await Vault.set({ syncState: { etag: 'neu' } });
  assert.strictEqual(Vault.status().mode, 'locked');
  await rejectsWith(Vault.get('syncState'), 'locked');
  await Vault.unlock(PASSWORD);
  same(await Vault.get('syncState'), { syncState: { etag: 'neu' } });
});

test('Sperren während removePassword: läuft zu Ende, nichts geht verloren', async () => {
  const local = { value: sample() };
  const { Vault } = boot(local);
  await Vault.ready;
  await Vault.setPassword(PASSWORD);
  const removal = Vault.removePassword(PASSWORD);
  await midDerive();
  Vault.lock();
  await removal;
  assert.strictEqual(Vault.status().mode, 'plain');
  assert.deepStrictEqual(local.value, sample());
});

test('Auto-Lock nur 0, 5, 15 oder 60', async () => {
  const local = { value: { lockSettings: { autoLockMinutes: 7 } } };
  const { Vault } = boot(local);
  await Vault.ready;
  assert.strictEqual(Vault.status().autoLockMinutes, 15);
  for (const bad of [7, -1, NaN, '5', null]) await rejectsWith(Vault.setAutoLock(bad), 'invalid');
  await Vault.setAutoLock(60);
  assert.strictEqual(Vault.status().autoLockMinutes, 60);
});


// ─── Background-Skripte mit Tresor ───────────────────────────────────────────

test('Anmelden klappt nach dem Entsperren', async () => {
  const local = { value: {} };
  const first = bootAll(local);
  await first.Vault.ready;
  assert.strictEqual((await first.send(webauthn('webauthn-create', 'a.com'))).success, true);
  await first.Vault.setPassword(PASSWORD);
  assert.ok(!('passkeys' in local.value));

  const second = bootAll(local);
  await second.Vault.ready;
  same(await second.send(webauthn('webauthn-check', 'a.com')), { found: false, locked: true });
  const locked = await second.send(webauthn('webauthn-get', 'a.com'));
  assert.strictEqual(locked.error.name, 'NotAllowedError');
  assert.strictEqual(locked.error.message, 'errorLocked');
  const created = await second.send(webauthn('webauthn-create', 'b.com'));
  assert.strictEqual(created.error.message, 'errorLocked');

  same(await second.send({ action: 'vault-unlock', password: 'falsch1234' }), { error: 'wrong-password' });
  same(await second.send({ action: 'vault-unlock', password: PASSWORD }), { ok: true });
  same(await second.send(webauthn('webauthn-check', 'a.com')), { found: true });
  assert.strictEqual((await second.send(webauthn('webauthn-get', 'a.com'))).success, true);
  assert.strictEqual((await second.Vault.get('passkeys')).passkeys[0].counter, 1);
  assert.ok(!('passkeys' in local.value));
});

test('Aktionen der Addon-Seiten melden gesperrt', async () => {
  const local = { value: sample() };
  const first = bootAll(local);
  await first.Vault.ready;
  await first.Vault.setPassword(PASSWORD);

  const second = bootAll(local);
  await second.Vault.ready;
  const before = JSON.stringify(local.value);
  for (const msg of [
    { action: 'list-passkeys' },
    { action: 'delete-passkey', credentialId: 'cred-1' },
    { action: 'import-passkeys', passkeys: [] },
    { action: 'sync-get-settings' },
    { action: 'sync-save-settings', settings: { serverUrl: 'x', username: 'u', appPassword: 'p', password: 'passwort123' } },
    { action: 'sync-now' },
    { action: 'fxsync-save-settings', settings: { password: 'passwort123' } },
  ]) {
    same(await second.send(msg), { error: 'locked' });
  }
  assert.strictEqual(JSON.stringify(local.value), before);
  same(await second.send({ action: 'vault-status' }), { mode: 'locked', autoLockMinutes: 15 });
});

test('Content Scripts dürfen keine Passkeys auflisten', async () => {
  const local = { value: {} };
  const { Vault, send } = bootAll(local);
  await Vault.ready;
  const page = 'https://evil.example/';
  assert.strictEqual(await send({ action: 'list-passkeys' }, page), undefined);
  assert.strictEqual(await send({ action: 'delete-passkey', credentialId: 'x' }, page), undefined);
  assert.strictEqual(await send({ action: 'vault-unlock', password: 'x' }, page), undefined);
  assert.strictEqual(await send({ action: 'list-passkeys' }, null), undefined);
  same(await send({ action: 'list-passkeys' }), { passkeys: [] });
});

test('Sync wartet im gesperrten Zustand und läuft nach dem Entsperren', async () => {
  const local = { value: {
    syncSettings: { enabled: true, serverUrl: 'https://cloud.example', username: 'u', folder: 'Passkeys', appPassword: 'app', password: 'sync-passwort' },
    fxSyncSettings: { enabled: true, password: 'sync-passwort' },
  } };
  const sync = { value: {} };
  // Der erste Start richtet nur das Passwort ein, sein Sync läuft gegen einen anderen Speicher
  const first = bootAll(local);
  await first.Vault.ready;
  await first.Vault.setPassword(PASSWORD);

  const second = bootAll(local, sync);
  await second.Vault.ready;
  second.clock.advance(60000);
  for (const fn of second.intervals) fn();
  second.listeners.changed.forEach(fn => fn({ passkeySync: { newValue: { gen: 'fremd' } } }, 'sync'));
  second.clock.advance(60000);
  await new Promise(resolve => setImmediate(resolve));
  assert.strictEqual(second.calls.fetch.length, 0);
  assert.strictEqual(second.calls.syncSet, 0);
  assert.strictEqual(second.ctx.syncPendingUnlock, true);
  assert.strictEqual(second.ctx.fxSyncPendingUnlock, true);

  await second.Vault.unlock(PASSWORD);
  await waitFor(() => second.calls.syncSet === 1 && second.calls.fetch.some(c => c.startsWith('PUT')));
  await waitFor(() => !second.ctx.syncRunning && !second.ctx.fxSyncRunning);
  assert.strictEqual(second.calls.fetch.filter(c => c.startsWith('GET')).length, 1);
  assert.strictEqual(second.calls.syncSet, 1);
  assert.strictEqual(second.ctx.syncPendingUnlock, false);
});

test('Übrig gebliebene Klartext-Schlüssel werden beim Entsperren übernommen', async () => {
  const local = { value: {} };
  const first = bootAll(local);
  await first.Vault.ready;
  await first.send(webauthn('webauthn-create', 'a.com'));
  await first.Vault.setPassword(PASSWORD);

  // So sieht 1.2.x nach einem Downgrade aus: Passkey im Klartext neben dem Tresor
  const other = { value: {} };
  const plain = bootAll(other);
  await plain.Vault.ready;
  await plain.send(webauthn('webauthn-create', 'b.com'));
  local.value.passkeys = other.value.passkeys;
  local.value.syncSettings = { enabled: false, serverUrl: 'https://alt.example' };

  const second = bootAll(local);
  await second.Vault.ready;
  await second.Vault.unlock(PASSWORD);
  await waitFor(() => !('passkeys' in local.value) && !('syncSettings' in local.value));
  const { passkeys, syncSettings } = await second.Vault.get(['passkeys', 'syncSettings']);
  same(passkeys.map(p => p.rpId).sort(), ['a.com', 'b.com']);
  assert.strictEqual(syncSettings.serverUrl, 'https://alt.example');
  assert.ok(local.value.vault);
});

test('vault-remove-password im gesperrten Zustand verliert keine Klartext-Reste', async () => {
  const local = { value: {} };
  const first = bootAll(local);
  await first.Vault.ready;
  await first.send(webauthn('webauthn-create', 'a.com'));
  await first.Vault.setPassword(PASSWORD);

  // Downgrade-Rest: Passkey im Klartext neben dem Tresor
  const other = { value: {} };
  const plain = bootAll(other);
  await plain.Vault.ready;
  await plain.send(webauthn('webauthn-create', 'b.com'));
  local.value.passkeys = other.value.passkeys;

  const second = bootAll(local);
  await second.Vault.ready;
  assert.strictEqual(second.Vault.status().mode, 'locked');
  same(await second.send({ action: 'vault-remove-password', currentPassword: 'falsch1234' }), { error: 'wrong-password' });
  same(await second.send({ action: 'vault-remove-password', currentPassword: PASSWORD }), { ok: true });
  assert.strictEqual(second.Vault.status().mode, 'plain');
  assert.ok(!('vault' in local.value));
  same(local.value.passkeys.map(p => p.rpId).sort(), ['a.com', 'b.com']);
});

// Gesperrten Zustand mit Passwort herstellen und neu starten
async function lockedBoot(opts) {
  const local = { value: {} };
  const first = bootAll(local);
  await first.Vault.ready;
  await first.Vault.setPassword(PASSWORD);
  const second = bootAll(local, { value: {} }, opts);
  await second.Vault.ready;
  assert.strictEqual(second.Vault.status().mode, 'locked');
  return second;
}

const CONTENT = 'https://example.org/';

test('concurrent unlock requests share one window', async () => {
  const app = await lockedBoot();
  const a = app.send({ action: 'vault-request-unlock', hostname: 'example.org' }, CONTENT);
  const b = app.send({ action: 'vault-request-unlock', hostname: 'example.org' }, CONTENT);
  await waitFor(() => app.calls.windowsCreate.length >= 1);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.strictEqual(app.calls.windowsCreate.length, 1);
  same(app.calls.windowsCreate[0], {
    type: 'popup', url: 'moz-extension://test/unlock/unlock.html?site=example.org', width: 380, height: 300,
  });
  // Die zweite Anfrage holt das vorhandene Fenster nach vorn
  assert.strictEqual(app.calls.windowsUpdate.length, 1);
  assert.strictEqual(app.calls.windowsUpdate[0][0], 100);
  same(await app.send({ action: 'vault-unlock', password: PASSWORD }), { ok: true });
  same(await a, { unlocked: true });
  same(await b, { unlocked: true });
});

test('closing the unlock window resolves false', async () => {
  const app = await lockedBoot();
  const a = app.send({ action: 'vault-request-unlock', hostname: 'example.org' }, CONTENT);
  await waitFor(() => app.calls.windowsCreate.length === 1);
  await new Promise(resolve => setTimeout(resolve, 20));
  app.removed.windows.slice().forEach(fn => fn(100));
  same(await a, { unlocked: false });
  const b = app.send({ action: 'vault-request-unlock', hostname: 'example.org' }, CONTENT);
  await waitFor(() => app.calls.windowsCreate.length === 2);
  await new Promise(resolve => setTimeout(resolve, 20));
  app.removed.windows.slice().forEach(fn => fn(101));
  same(await b, { unlocked: false });
});

test('android fallback uses a tab', async () => {
  const app = await lockedBoot({ windows: false });
  const a = app.send({ action: 'vault-request-unlock', hostname: 'example.org' }, CONTENT);
  await waitFor(() => app.calls.tabsCreate.length === 1);
  await new Promise(resolve => setTimeout(resolve, 20));
  same(app.calls.tabsCreate[0], { url: 'moz-extension://test/unlock/unlock.html?site=example.org' });
  app.removed.tabs.slice().forEach(fn => fn(201));
  same(await a, { unlocked: false });
});

test('unlock request is a no-op when not locked and escapes the site', async () => {
  const plain = bootAll({ value: {} });
  await plain.Vault.ready;
  same(await plain.send({ action: 'vault-request-unlock', hostname: 'example.org' }, CONTENT), { unlocked: true });
  assert.strictEqual(plain.calls.windowsCreate.length, 0);

  const app = await lockedBoot();
  const a = app.send({ action: 'vault-request-unlock', hostname: 'a&b=c#x' }, CONTENT);
  await waitFor(() => app.calls.windowsCreate.length === 1);
  assert.ok(app.calls.windowsCreate[0].url.endsWith('?site=a%26b%3Dc%23x'));
  await app.send({ action: 'vault-unlock', password: PASSWORD });
  await a;
});

test('DOMException mit numerischem code wird nicht zu { error: 22 }', async () => {
  const local = { value: {} };
  const app = bootAll(local);
  await app.Vault.ready;
  const created = await app.send(webauthn('webauthn-create', 'a.com'));
  assert.strictEqual(created.success, true);
  const id = local.value.passkeys[0].credentialId;
  local.beforeSet = () => { throw new DOMException('Speicher voll', 'QuotaExceededError'); };
  const res = await app.send({ action: 'delete-passkey', credentialId: id });
  assert.strictEqual(typeof res.error, 'string', 'Fehler ist Text, war ' + JSON.stringify(res));
  assert.strictEqual(res.error, 'Speicher voll');
  assert.strictEqual(new DOMException('x', 'QuotaExceededError').code, 22);
  // Textcodes des Tresors bleiben erhalten
  local.beforeSet = null;
  same(await app.send({ action: 'vault-unlock', password: 'x' }), { ok: true });
});

(async () => {
  let failed = 0;
  for (const { name, fn } of tests) {
    try { await fn(); console.log('ok   ' + name); }
    catch (err) { failed++; console.log('FAIL ' + name + '\n' + (err.stack || err)); }
  }
  if (failed) process.exit(1);
})();
