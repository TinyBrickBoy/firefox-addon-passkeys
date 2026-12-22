// Entsperr-Seite: Passwort eingeben, der Hintergrund-Prozess prüft es.
const t = (key, ...subs) => browser.i18n.getMessage(key, subs.map(String));

document.documentElement.lang = browser.i18n.getUILanguage();
document.querySelectorAll('[data-i18n]').forEach(node => {
  node.textContent = t(node.dataset.i18n);
});

const form = document.getElementById('form');
const input = document.getElementById('password');
const submit = document.getElementById('submit');
const errorBox = document.getElementById('error');

// Die Seite steht in ?site=, kann also von jeder Webseite beliebig gesetzt
// werden. Sie wird nur als Text angezeigt und ist reine Information.
const site = new URLSearchParams(location.search).get('site');
if (site) {
  const siteBox = document.getElementById('site');
  // Platzhalter als Marker, damit jede Sprache ihre Wortstellung behält
  const text = t('unlockSiteMessage', '\u0000');
  siteBox.textContent = text.includes('\u0000') ? text.replace('\u0000', site) : text + ' ' + site;
  siteBox.classList.remove('hidden');
}

function showError(message) {
  errorBox.textContent = message;
  errorBox.classList.remove('hidden');
}

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  errorBox.classList.add('hidden');
  submit.disabled = true;
  try {
    const res = await browser.runtime.sendMessage({ action: 'vault-unlock', password: input.value });
    if (res && res.ok) {
      window.close();
      return;
    }
    showError(res && res.error === 'wrong-password'
      ? t('unlockErrorWrongPassword')
      : t('errorUnknown'));
    input.select();
  } catch (err) {
    showError(err.message || t('errorUnknown'));
  } finally {
    submit.disabled = false;
  }
});

// Abbrechen schließt das Fenster. Der Hintergrund-Prozess wertet das Schließen
// als "nicht entsperrt", die Seite läuft dann ohne den Passkey-Manager weiter.
// Auf Android ist es ein Tab, den window.close() nicht immer schließen darf.
function cancel() {
  browser.tabs.getCurrent()
    .then(tab => browser.tabs.remove(tab.id))
    .catch(() => window.close());
}

document.getElementById('cancel').addEventListener('click', cancel);
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') cancel();
});
