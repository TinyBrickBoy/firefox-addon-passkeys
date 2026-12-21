// rpId-Test: Eine Seite darf nur Passkeys ihrer eigenen Domain (oder einer
// übergeordneten Domain) benutzen und nichts über Passkeys anderer Seiten
// erfahren.
//
// Aufruf: node tests/rpid.test.js

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');

function currentSources() {
  return JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8')).background.scripts
    .map(file => ({ file, code: fs.readFileSync(path.join(ROOT, file), 'utf8') }));
}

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

// Startet die Background-Skripte in einem eigenen Kontext, wie Firefox es tut
function boot(local) {
  const browser = {
    storage: { local: storageArea(local), sync: storageArea({ value: {} }), onChanged: { addListener() {} } },
    // Platzhalter mitgeben, damit der Test sieht, was in der Meldung landet
    i18n: { getMessage: (key, subs) => [key, ...[].concat(subs || [])].join('|') },
    runtime: { onMessage: { addListener() {} }, getURL: p => 'moz-extension://test/' + p },
  };
  const ctx = vm.createContext({
    browser, crypto, TextEncoder, TextDecoder, btoa, atob, DOMException, structuredClone,
    unescape, encodeURIComponent,
    console: { log() {}, error() {} },
    setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0,
    fetch: async () => { throw new Error('offline'); },
  });
  const globalize = code => code
    .replace(/^const /gm, 'var ')
    .replace(/^let /gm, 'var ')
    .replace(/^class (\w+)/gm, 'var $1 = class $1');
  for (const { file, code } of currentSources()) vm.runInContext(globalize(code), ctx, { filename: file });
  return ctx;
}

const createOptions = rpId => ({
  rp: { id: rpId },
  user: { id: { __buf: true, data: [1, 2, 3] }, name: 'user@' + rpId, displayName: 'User' },
  challenge: { __buf: true, data: [5, 6] },
});
const getOptions = rpId => ({ rpId, challenge: { __buf: true, data: [7, 8] } });

async function errorOf(promise) {
  try { await promise; return null; } catch (err) { return err; }
}

(async () => {
  const errors = [];
  const expect = (ok, what) => { console.log((ok ? 'ok   ' : 'FAIL ') + what); if (!ok) errors.push(what); };

  const local = { value: {} };
  const ctx = boot(local);
  await ctx.handleCreate(createOptions('bank.com'), 'https://bank.com', 'bank.com');
  await ctx.handleCreate(createOptions('example.com'), 'https://www.example.com', 'www.example.com');
  await ctx.handleCreate(createOptions('login.other.org'), 'https://login.other.org', 'login.other.org');

  // Fremde Seite fragt nach bank.com
  let err = await errorOf(ctx.handleGet(getOptions('bank.com'), 'https://attacker.com', 'attacker.com'));
  expect(err && err.name === 'SecurityError', 'get mit fremder rpId -> SecurityError');
  err = await errorOf(ctx.handleGet(getOptions('BANK.COM'), 'https://attacker.com', 'attacker.com'));
  expect(err && err.name === 'SecurityError', 'get mit fremder rpId in Großbuchstaben -> SecurityError');
  err = await errorOf(ctx.handleGet(getOptions('bank.com'), 'https://evilbank.com', 'evilbank.com'));
  expect(err && err.name === 'SecurityError', 'get von evilbank.com für bank.com -> SecurityError');
  err = await errorOf(ctx.handleGet(getOptions('com'), 'https://bank.com', 'bank.com'));
  expect(err && err.name === 'SecurityError', 'get mit Top-Level-Domain als rpId -> SecurityError');
  err = await errorOf(ctx.handleGet(getOptions(''), 'https://bank.com', ''));
  expect(err && err.name === 'SecurityError', 'get mit leerer rpId und leerem Hostnamen -> SecurityError');
  err = await errorOf(ctx.handleCreate(createOptions('bank.com'), 'https://attacker.com', 'attacker.com'));
  expect(err && err.name === 'SecurityError', 'create mit fremder rpId -> SecurityError');

  const check = async (rpId, hostname) => (await ctx.hasPasskey(getOptions(rpId), hostname)).found;
  expect(await check('bank.com', 'attacker.com') === false, 'check mit fremder rpId -> found:false');
  expect(await check('other.org', 'attacker.com') === false, 'check mit fremder Elterndomain -> found:false');
  expect(await check(undefined, 'sub.bank.com') === false, 'check ohne rpId auf Subdomain findet keinen Passkey der Elterndomain');
  expect(await check('bank.com', 'bank.com') === true, 'check auf eigener Domain -> found:true');
  expect(await check('example.com', 'www.example.com') === true, 'check mit Elterndomain als rpId -> found:true');
  expect(await check('Example.COM', 'www.example.com') === true, 'check ignoriert Groß-/Kleinschreibung');
  expect(await check('other.org', 'login.other.org') === false, 'check mit Elterndomain findet keinen Passkey einer Subdomain');

  // Eigene Domain und Elterndomain funktionieren weiter
  const own = await ctx.handleGet(getOptions('bank.com'), 'https://bank.com', 'bank.com');
  expect(own.id === local.value.passkeys.find(p => p.rpId === 'bank.com').credentialId, 'get auf eigener Domain');
  const parent = await ctx.handleGet(getOptions('example.com'), 'https://www.example.com', 'www.example.com');
  expect(parent.id === local.value.passkeys.find(p => p.rpId === 'example.com').credentialId, 'get mit Elterndomain als rpId');
  const rpIdHash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode('example.com')));
  expect(Buffer.from(parent.response.authenticatorData.slice(0, 32)).equals(Buffer.from(rpIdHash)), 'authData enthält den Hash der angefragten rpId');

  // Kein Passkey: Meldung nennt keine anderen gespeicherten Domains
  err = await errorOf(ctx.handleGet(getOptions('sub.bank.com'), 'https://sub.bank.com', 'sub.bank.com'));
  expect(err && err.name === 'NotAllowedError', 'kein Passkey für Subdomain -> NotAllowedError');
  expect(err && !/example\.com|other\.org|\|bank\.com/.test(err.message), 'Fehlermeldung verrät keine anderen Domains: ' + (err && err.message));

  process.exit(errors.length ? 1 : 0);
})().catch(err => {
  console.error(err);
  process.exit(1);
});
