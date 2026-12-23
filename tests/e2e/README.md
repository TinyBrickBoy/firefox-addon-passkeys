# Ende-zu-Ende-Tests (Firefox)

Testet das Add-on in einem echten Firefox gegen eine lokale Relying Party
(„virtueller Anbieter“). Das Add-on selbst bleibt ohne Abhängigkeiten, nur
dieser Ordner hat eigene (`puppeteer-core`, `@simplewebauthn/server`).

```sh
cd tests/e2e && npm ci && cd ../..
node tests/e2e/run.js                          # dieses Repo testen
node tests/e2e/run.js --addon /pfad/zum/checkout
node tests/e2e/run.js --headed --only "c."     # sichtbar, nur Szenario c
```

Optionen: `--addon <ordner>` (Standard: Wurzel dieses Repos), `--repo <ordner>`
(Git-Repo mit den Versions-Tags, Standard: das Repo von `--addon`), `--headed`,
`--only <text>` (mehrfach möglich), `--firefox <pfad>` (sonst `FIREFOX_BIN`
oder `firefox` im PATH). Braucht Node 22+, Firefox 140+ und die Git-Tags
(`git fetch --tags`). Treiber werden keine heruntergeladen: puppeteer spricht
WebDriver BiDi direkt mit dem installierten Firefox.

## Aufbau

- `lib/rp-server.js` – Relying Party auf `http://localhost:<port>` (rpId
  `localhost`). Prüft Registrierung (Attestierung `none`) und Anmeldung
  (Signatur, rpIdHash, Origin, Challenge, steigender Zähler, userHandle) mit
  `@simplewebauthn/server`. Unter `http://127.0.0.1:<port>` und
  `http://evil.localhost:<port>` ist dieselbe Seite eine fremde Seite.
- `lib/firefox.js` – startet Firefox headless mit frischem Profil, installiert
  das Add-on als temporäres Add-on aus einem Ordner und bedient den Dialog.
- `scenarios.js` – die Szenarien a–f, `vault-scenarios.js` – Master-Passwort
  (g–q), `run.js` – Aufruf und Zusammenfassung.

## Wie der Dialog bedient wird

Ab 1.2.5 liegt der Dialog in einem geschlossenen Shadow Root, nimmt nur echte
Klicks an und ist 500 ms gesperrt; „Abbrechen“ hat anfangs den Fokus. Die Tests
benutzen echte Eingaben über BiDi (`input.performActions`, für die Seite
`isTrusted`): 700 ms warten, dann **Tab** auf „Bestätigen“ und **Enter**.
Abbrechen ist Enter sofort (Fokus auf „Abbrechen“) oder Escape. Ältere
Versionen haben einen offenen Shadow Root: dort wird die Position des Knopfs
ausgelesen und mit der Maus geklickt.

## Migration (Szenario f)

Für jeden Versions-Tag wird der Stand per `git archive` ausgepackt (Version in
der manifest.json wie beim Release aus dem Tag), als temporäres Add-on
installiert, zwei Passkeys angelegt, einer benutzt und einer über das Popup
gelöscht. Danach wird das zu testende Add-on mit derselben ID **in dasselbe
Profil** installiert. Firefox behandelt das als Update (nicht Deinstallation)
und behält `storage.local`; der Test prüft das: Code der neuen Version aktiv,
Passkey-Liste im Popup unverändert, gelöschter Passkey bleibt gelöscht,
Anmeldung mit dem alten Passkey wird vom Server geprüft und der Zähler läuft
weiter. Die 1.0.0-Stände ohne Tag deckt `tests/upgrade.test.js` ab.

Das Popup (`moz-extension://…`) lässt BiDi nur mit Systemzugriff öffnen
(`MOZ_REMOTE_ALLOW_SYSTEM_ACCESS=1`); die interne UUID des Add-ons wird über
die Einstellung `extensions.webextensions.uuids` fest vorgegeben.

## Master-Passwort (Szenarien g–q)

Laufen nur, wenn das Add-on `unlock/unlock.html` hat, sonst werden sie mit
Hinweis übersprungen (main bleibt grün). Geprüft werden: Passwort setzen
(storage.local enthält nur noch `vault`, kein Schlüssel, keine rpId im
Klartext; gelesen mit `browser.storage.local.get(null)` in einer Seite des
Add-ons), gesperrt anmelden über Sperr-Dialog und Entsperr-Fenster, falsches
Passwort, Popup, Auto-Lock-Einstellung, Ändern/Entfernen, Zurücksetzen,
Sync-Felder beim Sperren, Migration von der letzten Version, Downgrade und
Upgrade sowie ein fremdes iframe.

- **Neustart**: Temporäre Add-ons überleben einen Neustart von Firefox nicht,
  unsignierte lassen sich in Release-Firefox nicht dauerhaft installieren.
  Der Test startet deshalb das Add-on mit `runtime.reload()` neu: Die
  Hintergrund-Seite beginnt wie beim Browserstart von vorn, storage.local
  bleibt.
- **Durchreichen**: Die Testseite gibt `get()` ein AbortSignal mit. Nur der
  native WebAuthn-Ablauf von Firefox beachtet es, das Add-on nicht. Ein
  `AbortError` heißt also: Die Anfrage ging an Firefox, das Add-on hat nichts
  signiert.
- **Entsperr-Fenster**: `windows.create` öffnet ein eigenes Fenster; der Test
  findet es über `location.href` aller offenen Seiten und tippt dort echt.
- Den Ablauf des Auto-Lock-Timers selbst wartet der Test nicht ab, das deckt
  `tests/vault.test.js` mit falschen Timern ab.
