// Content-Script: Injiziert injected.js und zeigt Passkey-UI
(function () {
  const t = (key, ...subs) => browser.i18n.getMessage(key, subs.map(String));

  const script = document.createElement('script');
  script.src = browser.runtime.getURL('injected.js');
  // injected.js läuft im Seitenkontext und hat keinen Zugriff auf browser.i18n
  script.dataset.i18n = JSON.stringify({
    errorPasskey: t('errorPasskey'),
    errorTimeout: t('errorTimeout'),
  });
  script.onload = function () { script.remove(); };
  (document.head || document.documentElement).appendChild(script);

  let activeModal = null;

  window.addEventListener('message', async function (event) {
    if (event.source !== window) return;
    const msg = event.data;
    if (!msg || msg._passkeyAddon !== 'request') return;

    const { type, id, options } = msg;
    const startedAt = Date.now();

    try {
      // Gesperrter Tresor: erst entsperren lassen, dann den normalen Ablauf
      // von vorn beginnen. Mehr als zwei Runden gibt es nicht, sonst könnte
      // eine Seite den Nutzer endlos fragen.
      let check;
      for (let round = 0; ; round++) {
        check = await browser.runtime.sendMessage({
          action: 'webauthn-check',
          options,
          hostname: window.location.hostname,
        });
        if (!check.locked) break;

        // Die Seite hört nach 5 Minuten nicht mehr zu, nichts mehr anzeigen
        if (isStale(startedAt)) {
          respond(id, null, { name: 'passthrough' });
          return;
        }
        // Fremde iframes bekommen keinen Dialog, sonst könnte jede Werbefläche
        // zur Passwort-Aufforderung des Add-ons verleiten
        if (isCrossOriginFrame()) {
          respond(id, null, { name: 'passthrough' });
          return;
        }
        // Bedingte Anfragen (Autofill) sollen keinen Dialog öffnen
        if (msg.mediation === 'conditional' || round >= 2) {
          respond(id, null, { name: 'passthrough' });
          return;
        }
        const choice = await showLockedModal(window.location.hostname);
        if (choice !== 'unlock') {
          respond(id, null, { name: 'passthrough' });
          return;
        }
        const unlock = await browser.runtime.sendMessage({
          action: 'vault-request-unlock',
          hostname: window.location.hostname,
        });
        if (!unlock || !unlock.unlocked) {
          respond(id, null, { name: 'passthrough' });
          return;
        }
      }
      if (type === 'get' && !check.found) {
        respond(id, null, { name: 'passthrough' });
        return;
      }

      if (isStale(startedAt)) {
        respond(id, null, { name: 'passthrough' });
        return;
      }
      const confirmed = await showModal(type, options);
      if (!confirmed) {
        respond(id, null, { name: 'NotAllowedError', message: t('errorCancelled') });
        return;
      }
      // Lange im Dialog gewartet: die Seite hat die Anfrage schon abgebrochen,
      // darum keinen Passkey mehr anlegen oder verwenden
      if (isStale(startedAt)) {
        respond(id, null, { name: 'NotAllowedError', message: t('errorCancelled') });
        return;
      }

      let result;
      try {
        result = await browser.runtime.sendMessage({
          action: type === 'create' ? 'webauthn-create' : 'webauthn-get',
          options,
          origin: window.location.origin,
          hostname: window.location.hostname,
        });
      } catch (err) {
        showError(err.message || String(err));
        respond(id, null, { name: 'UnknownError', message: err.message });
        return;
      }

      if (result.error) {
        showError(result.error.message || t('errorUnknown'));
        respond(id, null, result.error);
      } else {
        respond(id, { ...result, type }, null);
      }
    } catch (err) {
      respond(id, null, { name: 'UnknownError', message: err.message });
    }
  });

  // injected.js bricht Anfragen nach 300 s ab, hier etwas früher
  const REQUEST_TIMEOUT_MS = 290000;
  function isStale(startedAt) {
    return Date.now() - startedAt > REQUEST_TIMEOUT_MS;
  }

  // Frame, der nicht denselben Ursprung wie die oberste Seite hat
  function isCrossOriginFrame() {
    if (window === window.top) return false;
    try {
      return window.top.location.origin !== window.location.origin;
    } catch (err) {
      return true;
    }
  }

  function respond(id, result, error) {
    window.postMessage({ _passkeyAddon: 'response', id, result, error }, '*');
  }

  // ─── Shadow-Host ────────────────────────────────────────────────────────────

  const MODAL_CSS = `
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
    :host { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', system-ui, sans-serif; }
    :host {
      --bg:          #ffffff;
      --text:        #111111;
      --muted:       #666666;
      --btn-sec-bg:  #f0f0f5;
      --btn-sec-fg:  #555555;
      --btn-pri-bg:  #111111;
      --btn-pri-fg:  #ffffff;
      --shadow:      0 20px 60px rgba(0,0,0,0.18), 0 0 0 1px rgba(0,0,0,0.06);
      --overlay:     rgba(0,0,0,0.4);
    }
    @media (prefers-color-scheme: dark) {
      :host {
        --bg:          #1c1c1e;
        --text:        #f2f2f7;
        --muted:       #98989f;
        --btn-sec-bg:  #2c2c2e;
        --btn-sec-fg:  #ebebf5;
        --btn-pri-bg:  #f2f2f7;
        --btn-pri-fg:  #111111;
        --shadow:      0 20px 60px rgba(0,0,0,0.5), 0 0 0 1px rgba(255,255,255,0.06);
        --overlay:     rgba(0,0,0,0.6);
      }
    }
    .backdrop {
      position: fixed; inset: 0;
      background: var(--overlay);
      backdrop-filter: blur(4px);
      display: flex; align-items: center; justify-content: center;
      padding: 20px;
      animation: fadeIn 0.15s ease;
    }
    @keyframes fadeIn { from { opacity:0 } to { opacity:1 } }
    .card {
      background: var(--bg);
      border-radius: 20px;
      padding: 32px 28px 24px;
      width: 100%; max-width: 360px;
      box-shadow: var(--shadow);
      animation: slideUp 0.18s cubic-bezier(0.34,1.56,0.64,1);
    }
    @keyframes slideUp { from { opacity:0; transform:translateY(12px) } to { opacity:1; transform:translateY(0) } }
    .title  { font-size: 17px; font-weight: 700; color: var(--text); margin-bottom: 6px; }
    .error  { color: #c00; }
    .desc   { font-size: 14px; color: var(--muted); line-height: 1.5; margin-bottom: 24px; word-break: break-word; }
    .desc strong { color: var(--text); font-weight: 600; }
    .actions { display: flex; gap: 8px; justify-content: flex-end; }
    .btn {
      height: 38px; padding: 0 18px; border: none; border-radius: 10px;
      font-size: 14px; font-weight: 600; cursor: pointer;
      transition: opacity 0.12s, transform 0.1s;
    }
    .btn:hover  { opacity: 0.8; }
    .btn:active { transform: scale(0.97); }
    .btn:disabled { opacity: 0.5; cursor: default; transform: none; }
    .btn-cancel  { background: var(--btn-sec-bg); color: var(--btn-sec-fg); }
    .btn-confirm { background: var(--btn-pri-bg); color: var(--btn-pri-fg); }
  `;

  // Das Modal liegt in einem eigenen modalen <dialog>. So landet es im Top Layer
  // über modalen Dialogen der Seite, die sonst alles andere inert machen (#4).
  // <dialog> kann selbst keinen Shadow Root haben, daher steckt darin ein <div>.
  const DIALOG_CSS = [
    'all:initial', 'display:block', 'position:fixed', 'inset:0',
    'width:100%', 'height:100%', 'max-width:none', 'max-height:none',
    'margin:0', 'padding:0', 'border:0', 'background:transparent',
    'overflow:visible', 'z-index:2147483647',
  ].map(rule => rule + ' !important').join(';');

  // Bricht die offene Anfrage ab, solange das Bestätigungs-Modal offen ist
  let onModalCancel = null;
  let modalObserver = null;

  // So lange nach dem Öffnen nimmt "Bestätigen" keine Klicks an. Sonst könnte
  // die Seite das Modal genau dann öffnen, wenn ein Klick des Nutzers ansteht.
  const CONFIRM_DELAY_MS = 500;

  // Die Seite kann den <dialog> sehen und verändern. Schließt, entfernt oder
  // verändert sie ihn, gilt das als Abbrechen, nie als Bestätigen.
  function abortModal() {
    if (onModalCancel) onModalCancel();
    else closeModal();
  }

  function createHost() {
    abortModal();
    const dialog = document.createElement('dialog');
    dialog.style.cssText = DIALOG_CSS;
    // Escape schließt das Modal wie "Abbrechen", statt den Dialog nur zu verstecken
    dialog.addEventListener('cancel', (e) => {
      e.preventDefault();
      abortModal();
    });
    dialog.addEventListener('close', () => {
      if (activeModal === dialog) abortModal();
    });
    const host = document.createElement('div');
    host.style.cssText = 'all:initial !important;display:block !important;position:absolute !important;inset:0 !important;';
    // Geschlossen, damit Skripte der Seite nicht an die Buttons kommen
    const shadow = host.attachShadow({ mode: 'closed' });
    const style = document.createElement('style');
    style.textContent = MODAL_CSS;
    shadow.appendChild(style);
    dialog.appendChild(host);
    document.documentElement.appendChild(dialog);
    try {
      dialog.showModal();
    } catch (err) {
      dialog.setAttribute('open', '');
    }
    activeModal = dialog;

    // Erst nach showModal() beobachten, das setzt selbst das open-Attribut.
    // Am Dialog zählt jede Änderung, sonst im Dokument nur, ob er noch drin ist.
    modalObserver = new MutationObserver((records) => {
      if (activeModal !== dialog) return;
      const touched = records.some(r => r.target === dialog || dialog.contains(r.target));
      if (touched || !dialog.isConnected) abortModal();
    });
    modalObserver.observe(dialog, { attributes: true, childList: true, subtree: true });
    modalObserver.observe(document, { childList: true, subtree: true });
    return shadow;
  }

  function closeModal() {
    onModalCancel = null;
    if (modalObserver) {
      modalObserver.disconnect();
      modalObserver = null;
    }
    if (activeModal) {
      const dialog = activeModal;
      activeModal = null;
      if (dialog.open) dialog.close();
      dialog.remove();
    }
  }

  // Nur echte Eingaben des Nutzers zählen, keine Klicks aus Skripten der Seite
  function onUserClick(node, handler) {
    node.addEventListener('click', (e) => {
      if (!e.isTrusted) return;
      handler(e);
    });
  }

  // Liegt etwas aus der Seite über dem Modal, könnte es den Button verdecken
  function isCovered() {
    try {
      if (document.fullscreenElement) return true;
      if (document.querySelector(':popover-open')) return true;
    } catch (err) {
      // Ältere Browser kennen :popover-open nicht
    }
    return false;
  }

  function el(tag, className) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    return node;
  }

  // Baut eine übersetzte Nachricht auf, deren Platzhalter eigene Elemente werden.
  // Die Platzhalter werden als Marker angefordert, damit jede Sprache ihre eigene
  // Wortstellung behalten kann.
  function fillMessage(parent, key, values) {
    const text = t(key, ...values.map((_, i) => '\u0000' + i + '\u0000'));

    text.split(/\u0000(\d+)\u0000/).forEach((part, index) => {
      if (!part) return;
      if (index % 2 === 0) {
        parent.appendChild(document.createTextNode(part));
        return;
      }
      const value = values[Number(part)];
      const node = el(value.tag);
      node.textContent = value.text;
      parent.appendChild(node);
    });
  }

  function buildCard(shadow) {
    const backdrop = el('div', 'backdrop');
    const card = el('div', 'card');
    backdrop.appendChild(card);
    shadow.appendChild(backdrop);
    return { backdrop, card };
  }

  // ─── Bestätigungs-Modal ────────────────────────────────────────────────────

  function showModal(type, options) {
    return new Promise(function (resolve) {
      const isCreate = type === 'create';
      const rpName = String(options.rp
        ? (options.rp.name || options.rp.id || '')
        : (options.rpId || ''));
      const userName = String(options.user
        ? (options.user.displayName || options.user.name || '')
        : '');

      const shadow = createHost();
      const { backdrop, card } = buildCard(shadow);

      // Title
      const title = el('div', 'title');
      title.textContent = t(isCreate ? 'modalCreateTitle' : 'modalGetTitle');
      card.appendChild(title);

      // Beschreibung mit <strong> für die Website und optional <em> für den Nutzernamen
      const desc = el('div', 'desc');
      if (!isCreate) {
        fillMessage(desc, 'modalGetMessage', [{ tag: 'strong', text: rpName }]);
      } else if (userName) {
        fillMessage(desc, 'modalCreateMessageUser', [
          { tag: 'strong', text: rpName },
          { tag: 'em', text: userName },
        ]);
      } else {
        fillMessage(desc, 'modalCreateMessage', [{ tag: 'strong', text: rpName }]);
      }
      card.appendChild(desc);

      // Buttons
      const actions = el('div', 'actions');
      const btnCancel = el('button', 'btn btn-cancel');
      btnCancel.textContent = t('buttonCancel');
      const btnConfirm = el('button', 'btn btn-confirm');
      btnConfirm.textContent = t(isCreate ? 'buttonCreate' : 'buttonSignIn');
      actions.appendChild(btnCancel);
      actions.appendChild(btnConfirm);
      card.appendChild(actions);

      const cancel = () => { closeModal(); resolve(false); };
      onModalCancel = cancel;

      // Nicht vorausgewählt, damit Enter nicht sofort bestätigt
      btnCancel.focus();
      btnConfirm.disabled = true;
      const armedAt = performance.now() + CONFIRM_DELAY_MS;
      setTimeout(() => { btnConfirm.disabled = false; }, CONFIRM_DELAY_MS);

      onUserClick(btnConfirm, () => {
        if (performance.now() < armedAt || isCovered()) return;
        closeModal();
        resolve(true);
      });
      onUserClick(btnCancel, cancel);
      onUserClick(backdrop, (e) => { if (e.target === backdrop) cancel(); });
    });
  }

  // ─── Modal "Passkey-Manager ist gesperrt" ──────────────────────────────────

  // Liefert 'unlock' (nur nach echtem Klick) oder 'other'. Escape, Klick daneben
  // und Eingriffe der Seite zählen wie "Andere Methode verwenden".
  function showLockedModal(hostname) {
    return new Promise(function (resolve) {
      const shadow = createHost();
      const { backdrop, card } = buildCard(shadow);

      const title = el('div', 'title');
      title.textContent = t('modalLockedTitle');
      card.appendChild(title);

      const desc = el('div', 'desc');
      fillMessage(desc, 'modalLockedMessage', [{ tag: 'strong', text: hostname }]);
      card.appendChild(desc);

      const actions = el('div', 'actions');
      const btnOther = el('button', 'btn btn-cancel');
      btnOther.textContent = t('buttonOtherMethod');
      const btnUnlock = el('button', 'btn btn-confirm');
      btnUnlock.textContent = t('buttonUnlock');
      actions.appendChild(btnOther);
      actions.appendChild(btnUnlock);
      card.appendChild(actions);

      const other = () => { closeModal(); resolve('other'); };
      onModalCancel = other;

      btnOther.focus();
      btnUnlock.disabled = true;
      const armedAt = performance.now() + CONFIRM_DELAY_MS;
      setTimeout(() => { btnUnlock.disabled = false; }, CONFIRM_DELAY_MS);

      onUserClick(btnUnlock, () => {
        if (performance.now() < armedAt || isCovered()) return;
        closeModal();
        resolve('unlock');
      });
      onUserClick(btnOther, other);
      onUserClick(backdrop, (e) => { if (e.target === backdrop) other(); });
    });
  }

  // ─── Fehler-Modal ──────────────────────────────────────────────────────────

  function showError(message) {
    const shadow = createHost();
    const { backdrop, card } = buildCard(shadow);

    const title = el('div', 'title error');
    title.textContent = t('modalErrorTitle');
    card.appendChild(title);

    const desc = el('div', 'desc');
    desc.textContent = String(message);
    card.appendChild(desc);

    const actions = el('div', 'actions');
    const btnOk = el('button', 'btn btn-confirm');
    btnOk.textContent = t('buttonOk');
    actions.appendChild(btnOk);
    card.appendChild(actions);

    onUserClick(btnOk, closeModal);
    onUserClick(backdrop, (e) => { if (e.target === backdrop) closeModal(); });
  }
})();
