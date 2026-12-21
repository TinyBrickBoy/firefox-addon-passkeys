// Läuft im Seiten-Kontext (page context) – überschreibt navigator.credentials
(function () {
  if (window.__passkeyAddonInjected) return;
  window.__passkeyAddonInjected = true;

  // Übersetzte Texte, die das Content-Script am <script>-Tag hinterlegt hat –
  // browser.i18n ist hier nicht verfügbar.
  const i18n = (function () {
    try {
      return JSON.parse(document.currentScript.dataset.i18n);
    } catch (err) {
      return {};
    }
  })();
  const t = key => i18n[key] || key;

  const originalCreate = navigator.credentials.create.bind(navigator.credentials);
  const originalGet = navigator.credentials.get.bind(navigator.credentials);

  const pending = new Map();

  function bufToArray(val) {
    if (!val) return null;
    if (val instanceof ArrayBuffer) return Array.from(new Uint8Array(val));
    if (ArrayBuffer.isView(val)) return Array.from(new Uint8Array(val.buffer, val.byteOffset, val.byteLength));
    return val;
  }

  function serializeOptions(opts) {
    return JSON.parse(JSON.stringify(opts, function (key, value) {
      if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
        return { __buf: true, data: bufToArray(value) };
      }
      return value;
    }));
  }

  // Empfange Antworten vom Content-Script
  window.addEventListener('message', function (event) {
    if (event.source !== window) return;
    const msg = event.data;
    if (!msg || msg._passkeyAddon !== 'response') return;

    const entry = pending.get(msg.id);
    if (!entry) return;
    pending.delete(msg.id);

    if (msg.error && msg.error.name === 'passthrough') {
      // Kein Passkey gespeichert → original Browser-Flow
      const origOptions = entry.options;
      const original = entry.type === 'create' ? originalCreate : originalGet;
      original(origOptions).then(entry.resolve).catch(entry.reject);
    } else if (msg.error) {
      entry.reject(new DOMException(msg.error.message || t('errorPasskey'), msg.error.name || 'NotAllowedError'));
    } else {
      entry.resolve(deserializeCredential(msg.result, entry.options));
    }
  });

  function toBuffer(arr) {
    return new Uint8Array(arr).buffer;
  }

  function makeProp(value) {
    return { value, writable: true, enumerable: true, configurable: true };
  }

  function base64url(buf) {
    const bytes = new Uint8Array(buf);
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  // Erweiterungs-Ergebnisse: credProps meldet, dass der Passkey auffindbar
  // (discoverable) gespeichert wurde – das Add-on legt nur solche an.
  function extensionResults(type, options) {
    const ext = options && options.publicKey && options.publicKey.extensions;
    const results = {};
    if (type === 'create' && ext && ext.credProps) results.credProps = { rk: true };
    return results;
  }

  function deserializeCredential(raw, options) {
    if (!raw) return null;

    const clientDataJSON = toBuffer(raw.response.clientDataJSON);
    const id = raw.id;
    const rawIdBuf = toBuffer(raw.rawId);

    let response;
    let responseJSON;
    if (raw.type === 'create') {
      const attestationObject = toBuffer(raw.response.attestationObject);
      const authenticatorData = toBuffer(raw.response.authenticatorData);
      const publicKey = raw.response.publicKey ? toBuffer(raw.response.publicKey) : null;
      responseJSON = {
        clientDataJSON: base64url(clientDataJSON),
        authenticatorData: base64url(authenticatorData),
        transports: ['internal'],
        publicKeyAlgorithm: -7,
        attestationObject: base64url(attestationObject),
      };
      if (publicKey) responseJSON.publicKey = base64url(publicKey);

      try {
        response = Object.create(AuthenticatorAttestationResponse.prototype);
        Object.defineProperties(response, {
          clientDataJSON: makeProp(clientDataJSON),
          attestationObject: makeProp(attestationObject),
          getAuthenticatorData: makeProp(() => authenticatorData),
          getPublicKey: makeProp(() => publicKey),
          getPublicKeyAlgorithm: makeProp(() => -7),
          getTransports: makeProp(() => ['internal']),
        });
      } catch (_) {
        response = {
          clientDataJSON, attestationObject,
          getAuthenticatorData: () => authenticatorData,
          getPublicKey: () => publicKey, getPublicKeyAlgorithm: () => -7,
          getTransports: () => ['internal'],
        };
      }
    } else {
      const authenticatorData = toBuffer(raw.response.authenticatorData);
      const signature = toBuffer(raw.response.signature);
      const uh = raw.response.userHandle;
      const userHandle = uh && uh.length > 0 ? toBuffer(uh) : null;
      responseJSON = {
        clientDataJSON: base64url(clientDataJSON),
        authenticatorData: base64url(authenticatorData),
        signature: base64url(signature),
      };
      if (userHandle) responseJSON.userHandle = base64url(userHandle);

      try {
        response = Object.create(AuthenticatorAssertionResponse.prototype);
        Object.defineProperties(response, {
          clientDataJSON: makeProp(clientDataJSON),
          authenticatorData: makeProp(authenticatorData),
          signature: makeProp(signature),
          userHandle: makeProp(userHandle),
          getAuthenticatorData: makeProp(() => authenticatorData),
        });
      } catch (_) {
        response = {
          clientDataJSON, authenticatorData, signature, userHandle,
          getAuthenticatorData: () => authenticatorData,
        };
      }
    }

    const clientExtensionResults = extensionResults(raw.type, options);
    // Das native toJSON() des Prototyps wirft bei diesen nachgebauten Objekten,
    // deshalb liefern wir das JSON-Format aus WebAuthn Level 3 selbst.
    const toJSON = () => ({
      id,
      rawId: base64url(rawIdBuf),
      type: 'public-key',
      authenticatorAttachment: 'platform',
      clientExtensionResults: extensionResults(raw.type, options),
      response: Object.assign({}, responseJSON),
    });

    let credential;
    try {
      credential = Object.create(PublicKeyCredential.prototype);
      Object.defineProperties(credential, {
        id: makeProp(id),
        rawId: makeProp(rawIdBuf),
        type: makeProp('public-key'),
        response: makeProp(response),
        authenticatorAttachment: makeProp('platform'),
        getClientExtensionResults: makeProp(() => clientExtensionResults),
        toJSON: makeProp(toJSON),
      });
    } catch (_) {
      credential = {
        id, rawId: rawIdBuf, type: 'public-key', response,
        authenticatorAttachment: 'platform',
        getClientExtensionResults: () => clientExtensionResults,
        toJSON,
      };
    }

    return credential;
  }

  navigator.credentials.create = function (options) {
    if (!options || !options.publicKey) return originalCreate(options);

    return new Promise(function (resolve, reject) {
      const id = Math.random().toString(36).slice(2) + Date.now().toString(36);
      pending.set(id, { resolve, reject, options, type: 'create' });

      window.postMessage({
        _passkeyAddon: 'request',
        type: 'create',
        mediation: options.mediation || null,
        id,
        options: serializeOptions(options.publicKey),
      }, '*');

      // Timeout nach 5 Minuten
      setTimeout(function () {
        if (pending.has(id)) {
          pending.delete(id);
          reject(new DOMException(t('errorTimeout'), 'TimeoutError'));
        }
      }, 300000);
    });
  };

  navigator.credentials.get = function (options) {
    if (!options || !options.publicKey) return originalGet(options);

    return new Promise(function (resolve, reject) {
      const id = Math.random().toString(36).slice(2) + Date.now().toString(36);
      pending.set(id, { resolve, reject, options, type: 'get' });

      window.postMessage({
        _passkeyAddon: 'request',
        type: 'get',
        mediation: options.mediation || null,
        id,
        options: serializeOptions(options.publicKey),
      }, '*');

      setTimeout(function () {
        if (pending.has(id)) {
          pending.delete(id);
          reject(new DOMException(t('errorTimeout'), 'TimeoutError'));
        }
      }, 300000);
    });
  };

  // Feature-Erkennung: Seiten wie google.com fragen vor create(), ob ein
  // Plattform-Authenticator mit Nutzerverifikation vorhanden ist. Unter Linux
  // meldet Firefox hier false und die Seite bietet gar keinen Passkey an –
  // das Add-on ist aber genau so ein Authenticator.
  if (typeof PublicKeyCredential !== 'undefined') {
    const defineStatic = function (name, fn) {
      try {
        Object.defineProperty(PublicKeyCredential, name, {
          value: fn, writable: true, enumerable: true, configurable: true,
        });
      } catch (_) {}
    };

    defineStatic('isUserVerifyingPlatformAuthenticatorAvailable', {
      isUserVerifyingPlatformAuthenticatorAvailable() {
        return Promise.resolve(true);
      },
    }.isUserVerifyingPlatformAuthenticatorAvailable);

    const originalCapabilities = typeof PublicKeyCredential.getClientCapabilities === 'function'
      ? PublicKeyCredential.getClientCapabilities.bind(PublicKeyCredential)
      : null;
    defineStatic('getClientCapabilities', {
      getClientCapabilities() {
        const base = originalCapabilities
          ? originalCapabilities().catch(() => ({}))
          : Promise.resolve({});
        return base.then(caps => Object.assign({}, caps, {
          userVerifyingPlatformAuthenticator: true,
          passkeyPlatformAuthenticator: true,
          'extension:credProps': true,
        }));
      },
    }.getClientCapabilities);
  }
})();
