// Tresor für die sensiblen Daten (Master-Passwort).
// Wird als erstes Background-Script nach lib/backup-crypto.js geladen.
//
// Ohne Passwort reicht der Tresor alles unverändert an browser.storage.local
// durch. Mit Passwort liegen die sensiblen Schlüssel nur noch verschlüsselt in
// einem einzigen Eintrag `vault` (PBKDF2-SHA-256 + AES-GCM). Der abgeleitete,
// nicht exportierbare Schlüssel und die entschlüsselten Daten bleiben bis zum
// Sperren im Speicher des Background-Scripts.
//
// Modi: 'plain' (kein Passwort), 'locked', 'unlocked'.
// Fehler tragen einen `code`: 'locked', 'wrong-password', 'password-short'.

const Vault = (function () {
  const SENSITIVE_KEYS = ['passkeys', 'deletedPasskeys', 'syncSettings', 'syncState', 'fxSyncSettings', 'fxSyncState'];
  const ITERATIONS = 600000;
  const MIN_PASSWORD_LENGTH = 8;
  const DEFAULT_AUTO_LOCK = 15;

  let mode = 'plain';
  let key = null;    // CryptoKey, nur im Modus 'unlocked'
  let salt = null;
  let data = null;   // entschlüsselte Daten, nur im Modus 'unlocked'
  let autoLockMinutes = DEFAULT_AUTO_LOCK;
  let timer = null;
  const listeners = [];

  function toBase64(bytes) {
    let bin = '';
    bytes.forEach(b => { bin += String.fromCharCode(b); });
    return btoa(bin);
  }

  function fromBase64(str) {
    return Uint8Array.from(atob(str), c => c.charCodeAt(0));
  }

  function fail(code) {
    const err = new Error(code);
    err.code = code;
    return err;
  }

  function clone(value) {
    return JSON.parse(JSON.stringify(value));
  }

  function checkKeys(keys) {
    for (const k of keys) {
      if (!SENSITIVE_KEYS.includes(k)) throw new Error('Kein sensibler Schlüssel: ' + k);
    }
  }

  // ─── Verschlüsselung ───────────────────────────────────────────────────────

  async function deriveKey(password, keySalt, iterations) {
    const material = await crypto.subtle.importKey(
      'raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveKey']
    );
    return crypto.subtle.deriveKey(
      { name: 'PBKDF2', hash: 'SHA-256', salt: keySalt, iterations },
      material,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );
  }

  // Jeder Schreibvorgang bekommt einen frischen IV
  async function seal(cryptoKey, keySalt, payload) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const plain = new TextEncoder().encode(JSON.stringify(payload));
    const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, cryptoKey, plain);
    return {
      version: 1,
      kdf: { name: 'PBKDF2', hash: 'SHA-256', iterations: ITERATIONS, salt: toBase64(keySalt) },
      cipher: { name: 'AES-GCM', iv: toBase64(iv) },
      data: toBase64(new Uint8Array(cipher)),
    };
  }

  // Liefert { key, salt, data } oder wirft 'wrong-password'
  async function open(vault, password) {
    let keySalt, iv, cipher;
    try {
      keySalt = fromBase64(vault.kdf.salt);
      iv = fromBase64(vault.cipher.iv);
      cipher = fromBase64(vault.data);
    } catch (err) {
      throw fail('wrong-password');
    }
    const cryptoKey = await deriveKey(password, keySalt, vault.kdf.iterations);
    try {
      const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, cryptoKey, cipher);
      return { key: cryptoKey, salt: keySalt, data: JSON.parse(new TextDecoder().decode(plain)) };
    } catch (err) {
      throw fail('wrong-password');
    }
  }

  // ─── Zustand ───────────────────────────────────────────────────────────────

  function notify() {
    for (const fn of listeners) {
      try { fn(mode); } catch (err) { console.error('Vault-Listener:', err); }
    }
  }

  function setMode(next) {
    mode = next;
    notify();
  }

  function clearTimer() {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  }

  function startTimer() {
    clearTimer();
    if (mode !== 'unlocked' || !(autoLockMinutes > 0)) return;
    timer = setTimeout(lock, autoLockMinutes * 60000);
  }

  function lock() {
    clearTimer();
    key = null;
    salt = null;
    data = null;
    if (mode === 'unlocked') setMode('locked');
  }

  function touch() {
    if (mode === 'unlocked') startTimer();
  }

  // Alle Operationen laufen nacheinander, damit sich Schreibzugriffe nicht überholen
  let queue = Promise.resolve();
  function enqueue(task) {
    const run = queue.then(async () => { await ready; return task(); });
    queue = run.catch(() => {});
    return run;
  }

  const ready = (async function () {
    const stored = await browser.storage.local.get(['vault', 'lockSettings']);
    const minutes = stored.lockSettings && stored.lockSettings.autoLockMinutes;
    if (Number.isFinite(minutes) && minutes >= 0) autoLockMinutes = minutes;
    mode = stored.vault ? 'locked' : 'plain';
  })();

  function status() {
    return { mode, autoLockMinutes };
  }

  function pick(source, keys) {
    const out = {};
    for (const k of keys) if (k in source) out[k] = clone(source[k]);
    return out;
  }

  // Aktuell entschlüsselten Stand neu verschlüsseln und schreiben. Wurde
  // inzwischen gesperrt, bleibt der Speicher unverändert.
  async function commit(nextData) {
    const usedKey = key;
    const vault = await seal(usedKey, salt, nextData);
    if (key !== usedKey) throw fail('locked');
    await browser.storage.local.set({ vault });
    data = nextData;
  }

  // ─── Lesen und Schreiben ───────────────────────────────────────────────────

  function get(keys) {
    keys = [].concat(keys);
    return enqueue(async () => {
      checkKeys(keys);
      if (mode === 'plain') return browser.storage.local.get(keys);
      if (mode === 'locked') throw fail('locked');
      return pick(data, keys);
    });
  }

  function set(items) {
    return enqueue(async () => {
      checkKeys(Object.keys(items));
      if (mode === 'plain') return browser.storage.local.set(items);
      if (mode === 'locked') throw fail('locked');
      await commit({ ...data, ...clone(items) });
    });
  }

  function remove(keys) {
    keys = [].concat(keys);
    return enqueue(async () => {
      checkKeys(keys);
      if (mode === 'plain') return browser.storage.local.remove(keys);
      if (mode === 'locked') throw fail('locked');
      const next = { ...data };
      for (const k of keys) delete next[k];
      await commit(next);
    });
  }

  // ─── Passwort ──────────────────────────────────────────────────────────────

  function unlock(password) {
    return enqueue(async () => {
      if (mode === 'plain' || mode === 'unlocked') return;
      const { vault } = await browser.storage.local.get('vault');
      const opened = await open(vault, password);
      key = opened.key;
      salt = opened.salt;
      data = opened.data;
      setMode('unlocked');
      startTimer();
    });
  }

  // Plain → Tresor (ohne currentPassword) oder Passwort ändern (entsperrt, mit currentPassword)
  function setPassword(newPassword, currentPassword) {
    return enqueue(async () => {
      if (mode === 'locked') throw fail('locked');
      if (typeof newPassword !== 'string' || newPassword.length < MIN_PASSWORD_LENGTH) throw fail('password-short');

      let payload;
      if (mode === 'unlocked') {
        const { vault } = await browser.storage.local.get('vault');
        await open(vault, currentPassword || '');
        payload = data;
      } else {
        payload = pick(await browser.storage.local.get(SENSITIVE_KEYS), SENSITIVE_KEYS);
      }

      const newSalt = crypto.getRandomValues(new Uint8Array(16));
      const newKey = await deriveKey(newPassword, newSalt, ITERATIONS);
      const vault = await seal(newKey, newSalt, payload);
      // Erst den Tresor schreiben, dann die Klartext-Schlüssel entfernen
      await browser.storage.local.set({ vault });
      await browser.storage.local.remove(SENSITIVE_KEYS);
      key = newKey;
      salt = newSalt;
      data = payload;
      setMode('unlocked');
      startTimer();
    });
  }

  // Tresor → Plain. Erst die Klartext-Schlüssel schreiben, dann den Tresor entfernen.
  function removePassword(currentPassword) {
    return enqueue(async () => {
      if (mode === 'plain') return;
      const { vault } = await browser.storage.local.get('vault');
      const opened = await open(vault, currentPassword);
      await browser.storage.local.set(opened.data);
      await browser.storage.local.remove('vault');
      lock();
      setMode('plain');
    });
  }

  // Passwort vergessen: lokale Daten verwerfen, zurück in den Modus 'plain'
  function reset() {
    return enqueue(async () => {
      await browser.storage.local.remove(['vault', ...SENSITIVE_KEYS]);
      lock();
      setMode('plain');
    });
  }

  function setAutoLock(minutes) {
    return enqueue(async () => {
      if (!Number.isFinite(minutes) || minutes < 0) throw new Error('Ungültige Auto-Lock-Zeit');
      await browser.storage.local.set({ lockSettings: { autoLockMinutes: minutes } });
      autoLockMinutes = minutes;
      startTimer();
    });
  }

  // ─── Reste im Klartext (z. B. von 1.2.x nach einem Downgrade) ──────────────

  function plainLeftovers() {
    return enqueue(async () => {
      const { vault } = await browser.storage.local.get('vault');
      if (!vault) return {};
      return browser.storage.local.get(SENSITIVE_KEYS);
    });
  }

  function clearPlainLeftovers() {
    return enqueue(async () => {
      const { vault } = await browser.storage.local.get('vault');
      if (vault) await browser.storage.local.remove(SENSITIVE_KEYS);
    });
  }

  function addListener(fn) {
    listeners.push(fn);
  }

  return {
    SENSITIVE_KEYS, ready, status, get, set, remove, unlock, lock, setPassword,
    removePassword, reset, setAutoLock, touch, addListener, plainLeftovers, clearPlainLeftovers,
  };
})();
