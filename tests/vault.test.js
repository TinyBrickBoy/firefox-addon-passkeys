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

(async () => {
  let failed = 0;
  for (const { name, fn } of tests) {
    try { await fn(); console.log('ok   ' + name); }
    catch (err) { failed++; console.log('FAIL ' + name + '\n' + (err.stack || err)); }
  }
  if (failed) process.exit(1);
})();
