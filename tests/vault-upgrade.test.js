// Tresor-Upgrade-Test: Daten wandern zwischen Version 1.2.5 (ohne Tresor) und
// dem aktuellen Stand (mit Master-Passwort) in beide Richtungen, ohne dass
// Passkeys verloren gehen.
//
// Aufruf: node tests/vault-upgrade.test.js   (braucht den Git-Tag 1.2.5)

const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const PASSWORD = 'passwort123';
const OLD = '1.2.5';
const SENSITIVE = ['passkeys', 'deletedPasskeys', 'syncSettings', 'fxSyncSettings'];

const git = (...args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' });
const scriptsOf = manifest => JSON.parse(manifest).background.scripts;
const oldSources = () => scriptsOf(git('show', OLD + ':manifest.json')).map(file => ({ file, code: git('show', OLD + ':' + file) }));
const currentSources = () => scriptsOf(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'))
  .map(file => ({ file, code: fs.readFileSync(path.join(ROOT, file), 'utf8') }));

function storageArea(data) {
  return {
    async get(keys) {
      if (keys === null) return structuredClone(data.value);
      const out = {};
      for (const key of [].concat(keys)) if (key in data.value) out[key] = structuredClone(data.value[key]);
      return out;
    },
    async set(items) { Object.assign(data.value, structuredClone(items)); },
    async remove(keys) { for (const key of [].concat(keys)) delete data.value[key]; },
  };
}

// Startet die Background-Skripte einer Version auf dem übergebenen Speicher
function boot(sources, local, sync = { value: {} }) {
  const ctx = vm.createContext({
    browser: {
      storage: { local: storageArea(local), sync: storageArea(sync), onChanged: { addListener() {} } },
      i18n: { getMessage: key => key },
      runtime: { onMessage: { addListener() {} }, getURL: p => 'moz-extension://test/' + p },
    },
    crypto, TextEncoder, TextDecoder, btoa, atob, DOMException, structuredClone,
    unescape, encodeURIComponent,
    console: { log() {}, error() {} },
    setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0,
    fetch: async () => { throw new Error('offline'); },
  });
  const globalize = code => code
    .replace(/^const /gm, 'var ')
    .replace(/^let /gm, 'var ')
    .replace(/^class (\w+)/gm, 'var $1 = class $1');
  for (const { file, code } of sources) vm.runInContext(globalize(code), ctx, { filename: file });
  return ctx;
}

async function settle(ctx) {
  for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));
  if (ctx.withStorageLock) await ctx.withStorageLock(async () => {});
}

const createOptions = rpId => ({
  rp: { id: rpId },
  user: { id: { __buf: true, data: [1, 2, 3] }, name: 'user@' + rpId, displayName: 'User' },
  challenge: { __buf: true, data: [5, 6] },
});
const getOptions = rpId => ({ rpId, challenge: { __buf: true, data: [7, 8] } });

// Meldet sich an und prüft die Signatur mit dem öffentlichen Schlüssel aus `passkeys`
async function signsIn(ctx, passkeys, rpId) {
  const result = await ctx.handleGet(getOptions(rpId), 'https://' + rpId, rpId);
  const pk = passkeys.find(p => p.rpId === rpId);
  const key = await crypto.subtle.importKey(
    'raw', new Uint8Array([4, ...pk.publicKeyX, ...pk.publicKeyY]),
    { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']
  );
  const der = Buffer.from(result.response.signature);
  const rLen = der[3];
  const r = der.subarray(4, 4 + rLen);
  const s = der.subarray(6 + rLen, 6 + rLen + der[5 + rLen]);
  const fixed = b => { b = b[0] === 0 ? b.subarray(1) : b; return Buffer.concat([Buffer.alloc(32 - b.length), b]); };
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(result.response.clientDataJSON)));
  return crypto.subtle.verify(
    { name: 'ECDSA', hash: 'SHA-256' }, key,
    Buffer.concat([fixed(r), fixed(s)]),
    new Uint8Array([...result.response.authenticatorData, ...hash])
  );
}

const noPlainSensitive = local => SENSITIVE.every(key => !(key in local.value));
const vaultPasskeys = async ctx => (await ctx.Vault.get('passkeys')).passkeys || [];
// Objekte aus dem vm-Kontext haben andere Prototypen, darum über JSON vergleichen
const same = (actual, expected) => assert.deepStrictEqual(JSON.parse(JSON.stringify(actual)), expected);

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

test('Tresor, dann 1.2.5 legt Passkey an, dann wieder aktuell: beide im Tresor', async () => {
  const local = { value: {} };
  const current = currentSources();

  const first = boot(current, local);
  await first.Vault.ready;
  await first.handleCreate(createOptions('a.com'), 'https://a.com', 'a.com');
  await first.Vault.setPassword(PASSWORD);
  await settle(first);
  assert.ok(noPlainSensitive(local), 'nach setPassword nichts im Klartext');

  // Downgrade auf 1.2.5: kennt den Tresor nicht und schreibt im Klartext
  const old = boot(oldSources(), local);
  await settle(old);
  await old.handleCreate(createOptions('b.com'), 'https://b.com', 'b.com');
  await settle(old);
  same(local.value.passkeys.map(p => p.rpId), ['b.com'], '1.2.5 legt B im Klartext an');

  const again = boot(current, local);
  await again.Vault.ready;
  assert.strictEqual(again.Vault.status().mode, 'locked');
  await again.Vault.unlock(PASSWORD);
  await settle(again);
  const passkeys = await vaultPasskeys(again);
  same(passkeys.map(p => p.rpId).sort(), ['a.com', 'b.com']);
  assert.ok(noPlainSensitive(local), 'keine Klartext-Schlüssel mehr: ' + Object.keys(local.value));
  assert.ok(await signsIn(again, passkeys, 'a.com'), 'Anmelden mit A');
  assert.ok(await signsIn(again, await vaultPasskeys(again), 'b.com'), 'Anmelden mit B');
});

test('1.2.5 legt Passkey an, aktuell läuft im Klartext, dann Passwort setzen', async () => {
  const local = { value: {} };
  const current = currentSources();

  const old = boot(oldSources(), local);
  await old.handleCreate(createOptions('a.com'), 'https://a.com', 'a.com');
  await settle(old);

  const upgraded = boot(current, local);
  await upgraded.Vault.ready;
  await settle(upgraded);
  assert.strictEqual(upgraded.Vault.status().mode, 'plain');
  assert.ok(await signsIn(upgraded, local.value.passkeys, 'a.com'), 'Anmelden im Klartext-Modus');

  await upgraded.Vault.setPassword(PASSWORD);
  await settle(upgraded);
  assert.ok(noPlainSensitive(local), 'nach setPassword nichts im Klartext');

  const restarted = boot(current, local);
  await restarted.Vault.ready;
  assert.strictEqual(restarted.Vault.status().mode, 'locked');
  await restarted.Vault.unlock(PASSWORD);
  await settle(restarted);
  const passkeys = await vaultPasskeys(restarted);
  same(passkeys.map(p => p.rpId), ['a.com']);
  assert.ok(await signsIn(restarted, passkeys, 'a.com'), 'Anmelden nach Neustart und Entsperren');
});

(async () => {
  try {
    git('rev-parse', '--verify', OLD + '^{commit}');
  } catch (err) {
    console.error('Tag ' + OLD + ' fehlt, erst "git fetch --tags" ausführen');
    process.exit(1);
  }
  let failed = 0;
  for (const { name, fn } of tests) {
    try { await fn(); console.log('ok   ' + name); }
    catch (err) { failed++; console.log('FAIL ' + name + '\n' + (err.stack || err)); }
  }
  process.exit(failed ? 1 : 0);
})();
