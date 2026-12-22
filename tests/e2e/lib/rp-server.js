// Lokale Relying Party ("virtueller Anbieter") für die Ende-zu-Ende-Tests.
//
// Ein kleiner HTTP-Server auf http://localhost:<port>. localhost gilt in
// Firefox als sicherer Kontext, die rpId ist "localhost". Registrierung und
// Anmeldung werden mit @simplewebauthn/server vollständig geprüft: Attestierung
// (fmt none), Signatur, rpIdHash, Origin, Challenge, Zähler und userHandle.
//
// Derselbe Server antwortet auch auf http://127.0.0.1:<port>. Für den Browser
// ist das eine andere Seite (anderer Host), damit lässt sich prüfen, dass eine
// fremde Seite keine Passkeys von localhost benutzen kann.

const http = require('http');
const crypto = require('crypto');
const {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
} = require('@simplewebauthn/server');

const RP_ID = 'localhost';
const RP_NAME = 'E2E Test RP';

const PAGE = `<!doctype html>
<html lang="de">
<head><meta charset="utf-8"><title>E2E Relying Party</title></head>
<body>
  <h1>E2E Relying Party</h1>
  <input id="username" value="alice">
  <button id="register">Registrieren</button>
  <button id="login">Anmelden</button>
  <pre id="out"></pre>
  <script src="/client.js"></script>
</body>
</html>`;

// Läuft in der Seite. Baut das JSON der Antwort selbst aus den ArrayBuffern,
// damit auch alte Versionen des Add-ons ohne toJSON() funktionieren.
const CLIENT = `(function () {
  const b64u = buf => {
    const bytes = new Uint8Array(buf);
    let s = '';
    for (const b of bytes) s += String.fromCharCode(b);
    return btoa(s).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '');
  };
  const fromB64u = str => {
    const s = atob(str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4));
    return Uint8Array.from(s, c => c.charCodeAt(0));
  };
  const post = (path, body) => fetch(path, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  }).then(r => r.json());

  // Fehler als einfache Objekte, damit der Test sie auswerten kann
  const errorOf = err => ({ error: { name: err && err.name, message: err && err.message } });

  // options.viaToJSON: credential.toJSON() an den Server schicken statt des
  // selbst gebauten JSON, damit der Server toJSON() mitprüft
  async function register(username, options) {
    options = options || {};
    const opts = await post('/register/options', { username });
    const publicKey = Object.assign({}, opts, {
      challenge: fromB64u(opts.challenge),
      user: Object.assign({}, opts.user, { id: fromB64u(opts.user.id) }),
      excludeCredentials: (opts.excludeCredentials || []).map(c => Object.assign({}, c, { id: fromB64u(c.id) })),
    });
    let cred;
    try {
      cred = await navigator.credentials.create({ publicKey });
    } catch (err) {
      return errorOf(err);
    }
    const r = cred.response;
    const json = {
      id: cred.id, rawId: b64u(cred.rawId), type: cred.type,
      clientExtensionResults: cred.getClientExtensionResults ? cred.getClientExtensionResults() : {},
      response: {
        clientDataJSON: b64u(r.clientDataJSON),
        attestationObject: b64u(r.attestationObject),
        transports: r.getTransports ? r.getTransports() : [],
      },
    };
    let toJSON = null;
    if (typeof cred.toJSON === 'function') {
      try { toJSON = cred.toJSON(); } catch (err) { toJSON = { toJSONError: String(err) }; }
    }
    const verification = await post('/register/verify', {
      username, response: options.viaToJSON ? toJSON : json,
    });
    return { verification, toJSON, credentialId: cred.id };
  }

  async function login(options) {
    options = options || {};
    const opts = await post('/login/options', {});
    const publicKey = Object.assign({}, opts, options.publicKey || {}, { challenge: fromB64u(opts.challenge) });
    // Bestimmten Passkey verlangen (base64url-IDs)
    if (options.allowCredentialIds) {
      publicKey.allowCredentials = options.allowCredentialIds.map(id => ({ type: 'public-key', id: fromB64u(id) }));
    }
    const request = { publicKey };
    // Ein AbortSignal beachtet nur der native WebAuthn-Ablauf von Firefox, das
    // Add-on ignoriert es. AbortError heißt also: die Anfrage ging an Firefox
    // durch (passthrough), nicht an das Add-on.
    if (options.abortAfterMs) {
      const controller = new AbortController();
      setTimeout(() => controller.abort(), options.abortAfterMs);
      request.signal = controller.signal;
    }
    let cred;
    try {
      cred = await navigator.credentials.get(request);
    } catch (err) {
      return errorOf(err);
    }
    const r = cred.response;
    const json = {
      id: cred.id, rawId: b64u(cred.rawId), type: cred.type,
      clientExtensionResults: cred.getClientExtensionResults ? cred.getClientExtensionResults() : {},
      response: {
        clientDataJSON: b64u(r.clientDataJSON),
        authenticatorData: b64u(r.authenticatorData),
        signature: b64u(r.signature),
        userHandle: r.userHandle ? b64u(r.userHandle) : undefined,
      },
    };
    let toJSON = null;
    if (typeof cred.toJSON === 'function') {
      try { toJSON = cred.toJSON(); } catch (err) { toJSON = { toJSONError: String(err) }; }
    }
    const verification = await post('/login/verify', { response: options.viaToJSON ? toJSON : json });
    return { verification, toJSON, credentialId: cred.id };
  }

  window.rp = { register, login, fromB64u, b64u };

  // Knöpfe für Versuche von Hand (--headed)
  const out = document.getElementById('out');
  const show = p => p.then(v => { out.textContent = JSON.stringify(v, null, 2); });
  document.getElementById('register').onclick = () => show(register(document.getElementById('username').value));
  document.getElementById('login').onclick = () => show(login());
})();`;

const b64u = buf => Buffer.from(buf).toString('base64url');

/**
 * Startet die Relying Party. Der Zustand (Nutzer, Passkeys, Zähler) liegt im
 * Speicher und ist über `state` für die Tests sichtbar.
 */
async function startRelyingParty() {
  const state = {
    users: new Map(),          // username → { id (base64url), credentials: [] }
    credentials: new Map(),    // credentialId → { username, publicKey, counter, logins }
    challenges: { register: new Map(), login: new Set() },
    log: [],                   // jeder Aufruf der Prüf-Endpunkte, für Fehlermeldungen
  };
  let origin = null;

  function userFor(username) {
    if (!state.users.has(username)) {
      state.users.set(username, { id: b64u(crypto.randomBytes(16)), credentials: [] });
    }
    return state.users.get(username);
  }

  const routes = {
    'GET /': (req, res) => send(res, 200, PAGE, 'text/html; charset=utf-8'),
    'GET /client.js': (req, res) => send(res, 200, CLIENT, 'text/javascript; charset=utf-8'),
    // Seite, die eine andere Seite im iframe einbettet (?src=<url>)
    'GET /frame': (req, res) => {
      const src = new URL(req.url, 'http://x').searchParams.get('src') || '/';
      const attr = src.replace(/[&"<>]/g, c => ({ '&': '&amp;', '"': '&quot;', '<': '&lt;', '>': '&gt;' }[c]));
      send(res, 200, `<!doctype html><title>Einbettende Seite</title><h1>Fremde Seite</h1>`
        + `<iframe src="${attr}" width="600" height="400" allow="publickey-credentials-get *"></iframe>`,
      'text/html; charset=utf-8');
    },

    'POST /register/options': async (req, res, body) => {
      const user = userFor(body.username);
      const options = await generateRegistrationOptions({
        rpName: RP_NAME,
        rpID: RP_ID,
        userName: body.username,
        userDisplayName: body.username,
        userID: Buffer.from(user.id, 'base64url'),
        attestationType: 'none',
        excludeCredentials: user.credentials.map(id => ({ id })),
        authenticatorSelection: { residentKey: 'preferred', userVerification: 'preferred' },
      });
      state.challenges.register.set(options.challenge, body.username);
      json(res, options);
    },

    'POST /register/verify': async (req, res, body) => {
      const { response, username } = body;
      const challenge = challengeOf(response);
      if (state.challenges.register.get(challenge) !== username) {
        return fail(res, 'register', 'unbekannte Challenge');
      }
      state.challenges.register.delete(challenge);
      let result;
      try {
        result = await verifyRegistrationResponse({
          response,
          expectedChallenge: challenge,
          expectedOrigin: origin,
          expectedRPID: RP_ID,
          requireUserVerification: true,
        });
      } catch (err) {
        return fail(res, 'register', err.message);
      }
      if (!result.verified) return fail(res, 'register', 'nicht verifiziert');
      const info = result.registrationInfo;
      if (info.fmt !== 'none') return fail(res, 'register', 'Attestierung ' + info.fmt);
      const { credential } = info;
      state.credentials.set(credential.id, {
        username, publicKey: credential.publicKey, counter: credential.counter, logins: 0,
      });
      userFor(username).credentials.push(credential.id);
      state.log.push({ endpoint: 'register', ok: true, credentialId: credential.id });
      json(res, { verified: true, credentialId: credential.id, counter: credential.counter, fmt: info.fmt });
    },

    'POST /login/options': async (req, res) => {
      // Ohne allowCredentials: auffindbare Passkeys, das Add-on wählt selbst
      const options = await generateAuthenticationOptions({ rpID: RP_ID, userVerification: 'preferred' });
      state.challenges.login.add(options.challenge);
      json(res, options);
    },

    'POST /login/verify': async (req, res, body) => {
      const { response } = body;
      const challenge = challengeOf(response);
      if (!state.challenges.login.has(challenge)) return fail(res, 'login', 'unbekannte Challenge');
      state.challenges.login.delete(challenge);
      const stored = state.credentials.get(response.id);
      if (!stored) return fail(res, 'login', 'unbekannter Passkey ' + response.id);
      // userHandle muss zum Nutzer des Passkeys gehören
      const user = state.users.get(stored.username);
      if (response.response.userHandle !== user.id) {
        return fail(res, 'login', `userHandle ${response.response.userHandle} passt nicht zu ${user.id}`);
      }
      let result;
      try {
        result = await verifyAuthenticationResponse({
          response,
          expectedChallenge: challenge,
          expectedOrigin: origin,
          expectedRPID: RP_ID,
          credential: { id: response.id, publicKey: stored.publicKey, counter: stored.counter },
          requireUserVerification: true,
        });
      } catch (err) {
        return fail(res, 'login', err.message);
      }
      if (!result.verified) return fail(res, 'login', 'nicht verifiziert');
      const previousCounter = stored.counter;
      const { newCounter } = result.authenticationInfo;
      // simplewebauthn lehnt einen nicht steigenden Zähler schon selbst ab,
      // hier zusätzlich ausdrücklich, damit der Test nicht von der Bibliothek abhängt
      if (!(newCounter > previousCounter)) {
        return fail(res, 'login', `Zähler stieg nicht: ${previousCounter} → ${newCounter}`);
      }
      stored.counter = newCounter;
      stored.logins++;
      state.log.push({ endpoint: 'login', ok: true, credentialId: response.id, previousCounter, newCounter });
      json(res, {
        verified: true, credentialId: response.id, username: stored.username, previousCounter, newCounter,
      });
    },
  };

  function fail(res, endpoint, message) {
    state.log.push({ endpoint, ok: false, message });
    json(res, { verified: false, error: message });
  }

  const handler = async (req, res) => {
    const route = routes[req.method + ' ' + req.url.split('?')[0]];
    if (!route) return send(res, 404, 'not found', 'text/plain');
    try {
      let body = {};
      if (req.method === 'POST') {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      }
      await route(req, res, body);
    } catch (err) {
      send(res, 500, String(err && err.stack), 'text/plain');
    }
  };

  // Nur auf Loopback lauschen. "localhost" kann in Firefox auf 127.0.0.1 oder
  // ::1 auflösen, deshalb auf beiden Adressen mit demselben Port.
  const server = http.createServer(handler);
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const servers = [server];
  const server6 = http.createServer(handler);
  await new Promise(resolve => {
    server6.once('error', resolve); // Ohne IPv6 reicht 127.0.0.1
    server6.listen(port, '::1', () => { servers.push(server6); resolve(); });
  });
  origin = `http://localhost:${port}`;

  return {
    port,
    origin,
    // Andere Seite (anderer Host, gleicher Server) für die rpId-Prüfung
    foreignOrigin: `http://127.0.0.1:${port}`,
    state,
    close: () => Promise.all(servers.map(s => new Promise(resolve => { s.closeAllConnections(); s.close(resolve); }))),
  };
}

function challengeOf(response) {
  const clientData = JSON.parse(Buffer.from(response.response.clientDataJSON, 'base64url').toString('utf8'));
  return clientData.challenge;
}

function json(res, value) {
  send(res, 200, JSON.stringify(value), 'application/json');
}

function send(res, status, body, type) {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' });
  res.end(body);
}

module.exports = { startRelyingParty, RP_ID };
