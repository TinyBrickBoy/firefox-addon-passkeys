const $ = id => document.getElementById(id);
const t = (key, ...subs) => browser.i18n.getMessage(key, subs.map(String));

// Statische Texte aus popup.html übersetzen
document.documentElement.lang = browser.i18n.getUILanguage();
document.querySelectorAll('[data-i18n]').forEach(node => {
  node.textContent = t(node.dataset.i18n);
});

const loadingEl = $('loading');
const emptyEl   = $('empty');
const listEl    = $('list');
const dialogEl  = $('dialog');
const dialogMsg = $('dialog-msg');

let pendingId = null;

function fmt(iso) {
  if (!iso) return '';
  return new Date(iso).toLocaleDateString(browser.i18n.getUILanguage(), { day: '2-digit', month: '2-digit', year: 'numeric' });
}

function render(passkeys) {
  loadingEl.classList.add('hidden');

  if (!passkeys?.length) {
    emptyEl.classList.remove('hidden');
    return;
  }

  listEl.classList.remove('hidden');
  listEl.innerHTML = '';

  passkeys.forEach(pk => {
    const user = pk.userDisplayName || pk.userName || t('popupUnknownUser');
    const name = pk.rpName || pk.rpId;
    const meta = [fmt(pk.created), pk.counter ? t('popupUsageCount', pk.counter) : ''].filter(Boolean).join(' · ');

    const li = document.createElement('li');
    li.className = 'item';
    const body = document.createElement('div');
    body.className = 'item-body';

    const siteEl = document.createElement('div');
    siteEl.className = 'item-site';
    siteEl.title = pk.rpId;
    siteEl.textContent = name;
    body.appendChild(siteEl);

    const userEl = document.createElement('div');
    userEl.className = 'item-user';
    userEl.textContent = user;
    body.appendChild(userEl);

    if (meta) {
      const metaEl = document.createElement('div');
      metaEl.className = 'item-meta';
      metaEl.textContent = meta;
      body.appendChild(metaEl);
    }

    const delBtn = document.createElement('button');
    delBtn.className = 'btn-del';
    delBtn.title = t('popupDeleteTooltip');
    delBtn.textContent = '✕';

    li.appendChild(body);
    li.appendChild(delBtn);

    delBtn.onclick = () => {
      pendingId = pk.credentialId;
      dialogMsg.textContent = t('popupDeleteMessage', name, user);
      dialogEl.classList.remove('hidden');
    };

    listEl.appendChild(li);
  });
}

$('btn-cancel').onclick = () => { pendingId = null; dialogEl.classList.add('hidden'); };

$('btn-confirm').onclick = async () => {
  if (!pendingId) return;
  const id = pendingId;
  pendingId = null;
  dialogEl.classList.add('hidden');
  await browser.runtime.sendMessage({ action: 'delete-passkey', credentialId: id });
  load();
};

// Export und Import laufen in einem eigenen Tab, weil Firefox das Popup
// schließt, sobald sich der Datei-Dialog öffnet.
$('btn-backup').onclick = async () => {
  await browser.tabs.create({ url: browser.runtime.getURL('backup/backup.html') });
  window.close();
};

// ─── Master-Passwort ──────────────────────────────────────────────────────────

const lockedEl = $('locked');
const lockBtn = $('btn-lock');
const unlockInput = $('unlock-password');
const unlockError = $('unlock-error');

/** Zeigt statt der Liste das Entsperr-Formular. */
function showLocked() {
  loadingEl.classList.add('hidden');
  listEl.classList.add('hidden');
  emptyEl.classList.add('hidden');
  lockBtn.classList.add('hidden');
  unlockError.classList.add('hidden');
  unlockInput.value = '';
  lockedEl.classList.remove('hidden');
  unlockInput.focus();
}

$('locked').addEventListener('submit', async (e) => {
  e.preventDefault();
  unlockError.classList.add('hidden');
  const button = $('btn-unlock');
  button.disabled = true;
  try {
    const res = await browser.runtime.sendMessage({ action: 'vault-unlock', password: unlockInput.value });
    if (res && res.ok) {
      lockedEl.classList.add('hidden');
      unlockInput.value = '';
      load();
      return;
    }
    unlockError.textContent = res && res.error === 'wrong-password' ? t('unlockErrorWrongPassword') : t('errorUnknown');
    unlockError.classList.remove('hidden');
    unlockInput.select();
  } catch (err) {
    unlockError.textContent = err.message || t('errorUnknown');
    unlockError.classList.remove('hidden');
  } finally {
    button.disabled = false;
  }
});

lockBtn.onclick = async () => {
  await browser.runtime.sendMessage({ action: 'vault-lock' });
  showLocked();
};

async function load() {
  const status = await browser.runtime.sendMessage({ action: 'vault-status' });
  if (status.mode === 'locked') { showLocked(); return; }
  lockBtn.classList.toggle('hidden', status.mode !== 'unlocked');

  loadingEl.classList.remove('hidden');
  listEl.classList.add('hidden');
  emptyEl.classList.add('hidden');
  const res = await browser.runtime.sendMessage({ action: 'list-passkeys' });
  // Zwischenzeitlich gesperrt (z. B. Auto-Lock): wieder das Formular zeigen
  if (res.error === 'locked') { showLocked(); return; }
  render(res.passkeys);
}

load();
