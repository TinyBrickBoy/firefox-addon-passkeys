// Test für content-script.js und unlock/unlock.js in einem kleinen vm-Kontext
// ohne echten Browser. Geprüft werden nur Abläufe, die keine echte DOM-Darstellung
// brauchen: ob ein Dialog geöffnet wird, was an die Seite zurückgeht und welche
// Nachrichten an den Hintergrund-Prozess gehen.
//
// Aufruf: node tests/pages.test.js

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const read = file => fs.readFileSync(path.join(ROOT, file), 'utf8');

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

const stubElement = () => ({
  dataset: {}, style: {}, classList: { add() {}, remove() {}, toggle() {} },
  appendChild() {}, addEventListener() {}, remove() {}, setAttribute() {}, focus() {},
  attachShadow: () => stubElement(),
});

// ─── content-script.js ───────────────────────────────────────────────────────

function loadContentScript({ top = 'self', origin = 'https://example.org', sendMessage }) {
  const clock = { now: 1000000 };
  const created = [];
  const posted = [];
  const sent = [];
  const listeners = {};
  const win = {
    location: { origin, hostname: new URL(origin).hostname },
    addEventListener: (type, fn) => { listeners[type] = fn; },
    postMessage: msg => posted.push(msg),
  };
  Object.defineProperty(win, 'top', {
    get() {
      if (top === 'self') return win;
      if (top === 'blocked') return { get location() { throw new DOMException('cross-origin', 'SecurityError'); } };
      return { location: { origin: top } };
    },
  });
  const ctx = vm.createContext({
    window: win,
    document: {
      createElement: tag => { created.push(tag); return stubElement(); },
      head: stubElement(), documentElement: stubElement(),
      addEventListener() {}, querySelector: () => null,
    },
    browser: {
      i18n: { getMessage: key => key },
      runtime: {
        getURL: p => p,
        sendMessage: async msg => { sent.push(msg.action); return sendMessage(msg, clock); },
      },
    },
    MutationObserver: class { observe() {} disconnect() {} },
    performance: { now: () => 0 },
    Date: { now: () => clock.now },
    setTimeout: () => 0, JSON, String, Number,
  });
  vm.runInContext(read('content-script.js'), ctx, { filename: 'content-script.js' });
  const request = (type = 'create') => listeners.message({
    source: win,
    data: { _passkeyAddon: 'request', type, id: 'r1', mediation: null, options: { rp: { id: 'example.org' } } },
  });
  const responses = () => posted.filter(m => m._passkeyAddon === 'response').map(m => JSON.parse(JSON.stringify(m.error)));
  return { request, responses, created, sent, clock };
}

const lockedCheck = async () => ({ locked: true, found: false });

test('Top-Frame gesperrt: Dialog wird geöffnet', async () => {
  const cs = loadContentScript({ sendMessage: lockedCheck });
  await cs.request();
  assert.ok(cs.created.includes('dialog'), 'gesperrter Dialog erscheint');
});

test('Gleicher Ursprung im iframe gesperrt: Dialog wird geöffnet', async () => {
  const cs = loadContentScript({ top: 'https://example.org', sendMessage: lockedCheck });
  await cs.request();
  assert.ok(cs.created.includes('dialog'));
});

test('Fremder iframe gesperrt: durchreichen ohne Dialog (anderer Ursprung)', async () => {
  const cs = loadContentScript({ top: 'https://other.example', sendMessage: lockedCheck });
  await cs.request();
  assert.ok(!cs.created.includes('dialog'));
  assert.deepStrictEqual(cs.responses(), [{ name: 'passthrough' }]);
  assert.ok(!cs.sent.includes('vault-request-unlock'));
});

test('Fremder iframe gesperrt: durchreichen ohne Dialog (Zugriff blockiert)', async () => {
  const cs = loadContentScript({ top: 'blocked', sendMessage: lockedCheck });
  await cs.request();
  assert.ok(!cs.created.includes('dialog'));
  assert.deepStrictEqual(cs.responses(), [{ name: 'passthrough' }]);
});

test('Anfrage nach über 290 s: kein Dialog, kein Anlegen', async () => {
  const cs = loadContentScript({
    sendMessage: async (msg, clock) => { clock.now += 291000; return { locked: false, found: true }; },
  });
  await cs.request('create');
  assert.ok(!cs.created.includes('dialog'));
  assert.ok(!cs.sent.includes('webauthn-create'));
  assert.deepStrictEqual(cs.responses(), [{ name: 'passthrough' }]);
});

test('Anfrage nach über 290 s im gesperrten Zustand: kein Dialog', async () => {
  const cs = loadContentScript({
    sendMessage: async (msg, clock) => { clock.now += 291000; return { locked: true, found: false }; },
  });
  await cs.request('get');
  assert.ok(!cs.created.includes('dialog'));
  assert.deepStrictEqual(cs.responses(), [{ name: 'passthrough' }]);
});

test('Frische Anfrage ohne Sperre erreicht den Bestätigungsdialog', async () => {
  const cs = loadContentScript({ sendMessage: async () => ({ locked: false, found: true }) });
  await cs.request('create');
  assert.ok(cs.created.includes('dialog'));
});

// ─── unlock.js ───────────────────────────────────────────────────────────────

function loadUnlock({ getCurrent }) {
  const handlers = {};
  const docHandlers = {};
  const calls = { removed: [], closed: 0 };
  const element = id => ({
    id, classList: { add() {}, remove() {} }, textContent: '',
    addEventListener: (type, fn) => { handlers[id + ':' + type] = fn; },
  });
  const elements = {};
  const ctx = vm.createContext({
    location: { search: '' },
    window: { close: () => { calls.closed++; } },
    URLSearchParams,
    document: {
      documentElement: {},
      querySelectorAll: () => [],
      getElementById: id => (elements[id] = elements[id] || element(id)),
      addEventListener: (type, fn) => { docHandlers[type] = fn; },
    },
    browser: {
      i18n: { getMessage: key => key, getUILanguage: () => 'de' },
      runtime: { sendMessage: async () => ({}) },
      tabs: { getCurrent, remove: async id => { calls.removed.push(id); } },
    },
  });
  vm.runInContext(read('unlock/unlock.js'), ctx, { filename: 'unlock.js' });
  return { handlers, docHandlers, calls };
}
const tick = () => new Promise(resolve => setImmediate(resolve));

test('Unlock: Abbrechen schließt den Tab', async () => {
  const page = loadUnlock({ getCurrent: async () => ({ id: 7 }) });
  page.handlers['cancel:click']();
  await tick();
  assert.deepStrictEqual(page.calls.removed, [7]);
});

test('Unlock: Escape schließt den Tab', async () => {
  const page = loadUnlock({ getCurrent: async () => ({ id: 9 }) });
  page.docHandlers.keydown({ key: 'a' });
  await tick();
  assert.deepStrictEqual(page.calls.removed, []);
  page.docHandlers.keydown({ key: 'Escape' });
  await tick();
  assert.deepStrictEqual(page.calls.removed, [9]);
});

test('Unlock: ohne Tab-Zugriff fällt Abbrechen auf window.close zurück', async () => {
  const page = loadUnlock({ getCurrent: async () => { throw new Error('kein Tab'); } });
  page.handlers['cancel:click']();
  await tick();
  assert.strictEqual(page.calls.closed, 1);
});

(async () => {
  let failed = 0;
  for (const { name, fn } of tests) {
    try { await fn(); console.log('ok   ' + name); }
    catch (err) { failed++; console.log('FAIL ' + name + '\n' + (err.stack || err)); }
  }
  process.exit(failed ? 1 : 0);
})();
