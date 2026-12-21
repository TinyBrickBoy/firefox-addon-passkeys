# Master Password Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Optional master password that keeps all sensitive add-on data encrypted at rest, with unlock only in add-on UI and auto-lock.

**Architecture:** A new `lib/vault.js` (loaded first in the background) owns the sensitive `storage.local` keys. In plain mode it passes through to `storage.local`; with a password it keeps one AES-GCM-encrypted `vault` blob and, while unlocked, the derived key and decrypted data in memory. `background.js`, `sync.js` and `firefox-sync.js` read and write the sensitive keys only through the vault. Web pages that need a locked vault get an in-page "locked" dialog whose "Unlock" opens an add-on window/tab.

**Tech Stack:** Firefox MV2 WebExtension, plain JS, WebCrypto (PBKDF2-SHA-256 600 000 iterations, AES-GCM 256), Node `vm` test harness like `tests/upgrade.test.js`.

**Spec:** `docs/superpowers/specs/2026-12-21-master-password-design.md`

## Global Constraints

- Without a password, storage layout and behavior are exactly 1.2.x; `node tests/upgrade.test.js` must keep passing unchanged.
- Sensitive keys: `passkeys`, `deletedPasskeys`, `syncSettings`, `syncState`, `fxSyncSettings`, `fxSyncState`. With a password none of them may exist in plain `storage.local` after a successful write.
- Vault blob key `vault`: `{ version: 1, kdf: { name: 'PBKDF2', hash: 'SHA-256', iterations: 600000, salt }, cipher: { name: 'AES-GCM', iv }, data }`, base64 strings, fresh 12-byte IV per write, 16-byte salt.
- Plain key `lockSettings`: `{ autoLockMinutes }`, allowed values `0` (never) / `5` / `15` / `60`, default `15`.
- Minimum password length 8 (reuse `backupErrorPasswordShort`).
- Password is never typed into a web page; unlock UI is add-on pages only.
- All user-facing strings in `_locales/de`, `en`, `fr`. Code comments in German like the existing code.
- Commits: Conventional Commits in English, user's git identity, no Claude trailers. No push.

## Review Focus

1. Firefox closes between writing `vault` and removing the plain keys in `setPassword` → on next start the vault is locked and plain keys still exist; after unlock they must be merged and removed, nothing lost. (Task 2 test `leftover plain keys are merged and removed on unlock`.)
2. A sync timer or `storage.sync` change fires while locked → sync must not run against an empty store and must not overwrite remote data; it runs once after unlock. (Task 2 test `sync waits while locked and runs after unlock`.)
3. Wrong current password for change/remove → nothing changes, still unlocked/encrypted. (Task 1 test `change and remove reject a wrong current password`.)
4. Two pages request unlock at the same time → only one unlock window, both requests continue after one unlock. (Task 3 test `concurrent unlock requests share one window`.)
5. Import, export list, delete or sync-settings save while locked → clear "locked" error, no partial writes. (Task 2 test `extension actions report locked`.)

---

### Task 1: Vault module

**Files:**
- Create: `lib/vault.js`
- Modify: `manifest.json` (background scripts: `lib/vault.js` right after `lib/backup-crypto.js`)
- Test: `tests/vault.test.js` (new; copy the vm/browser harness pattern from `tests/upgrade.test.js`, with a fake clock for timers)

**Interfaces:**
- Produces global `Vault` with:
  - `Vault.SENSITIVE_KEYS: string[]`
  - `Vault.ready: Promise<void>` — resolves after startup detection (mode `plain` if no `vault` key, else `locked`)
  - `Vault.status(): { mode: 'plain'|'locked'|'unlocked', autoLockMinutes: number }`
  - `Vault.get(keys: string|string[]): Promise<object>` / `Vault.set(items: object): Promise<void>` / `Vault.remove(keys): Promise<void>` — only sensitive keys; locked → rejects with `err.code === 'locked'`
  - `Vault.unlock(password): Promise<void>` — wrong → `err.code === 'wrong-password'`
  - `Vault.lock(): void`
  - `Vault.setPassword(newPassword, currentPassword?): Promise<void>` — plain→encrypted (no current) or change (current required, must be unlocked); writes `vault` first, then removes plain sensitive keys; short → `err.code === 'password-short'`
  - `Vault.removePassword(currentPassword): Promise<void>` — writes plain keys first, then removes `vault`
  - `Vault.reset(): Promise<void>` — removes `vault` and all sensitive keys, mode `plain`
  - `Vault.setAutoLock(minutes): Promise<void>`; `Vault.touch(): void` restarts the auto-lock timer when unlocked
  - `Vault.addListener(fn: (mode) => void)` — called after every mode change
  - `Vault.plainLeftovers(): Promise<object>` — sensitive keys still present in plain `storage.local` while a vault exists (used by Task 2)
  - `Vault.clearPlainLeftovers(): Promise<void>`

- [ ] **Step 1: Write failing tests** in `tests/vault.test.js` (load only `lib/backup-crypto.js` + `lib/vault.js` in the harness):
  - `plain mode passes through`: `Vault.set({ passkeys: [x] })` → raw storage has `passkeys`.
  - `setPassword encrypts everything`: with all six sensitive keys present, `setPassword('passwort123')` → raw storage has only `vault` (+ `lockSettings` if set); `JSON.stringify(raw)` contains none of the test values (e.g. a private key `d` string, a server URL); `Vault.get('passkeys')` still returns them.
  - `restart is locked`: new harness instance on the same raw storage → `status().mode === 'locked'`, `get` rejects with `code 'locked'`.
  - `wrong password rejected`: `unlock('falsch1234')` → `code 'wrong-password'`, still locked; `unlock('passwort123')` → data readable.
  - `change and remove reject a wrong current password`: both reject, raw storage unchanged.
  - `change password`: after change, restart + old password fails, new works; salt differs.
  - `remove password`: raw storage has plain keys again and no `vault`.
  - `reset`: from locked → mode `plain`, no sensitive keys, no `vault`.
  - `auto-lock`: `setAutoLock(5)`, unlock, advance fake clock 5 min → `locked`; `touch()` at 4 min postpones; `0` never locks.
  - `password-short`: `setPassword('kurz')` rejects with `code 'password-short'`.
- [ ] **Step 2:** Run `node tests/vault.test.js` → fails (`Vault is not defined`).
- [ ] **Step 3:** Implement `lib/vault.js` as an IIFE like `lib/backup-crypto.js`. Derive key with PBKDF2 (non-extractable AES-GCM key); keep `{ key, salt, data }` in closure when unlocked; every `set/remove` re-encrypts `data` with a fresh IV and writes `vault`. Serialize writes internally (own promise queue). `lock()` drops key and data references.
- [ ] **Step 4:** Run `node tests/vault.test.js` and `node tests/upgrade.test.js` → both pass.
- [ ] **Step 5:** Commit `feat(vault): add encrypted storage for sensitive data`.

### Task 2: Route background, sync and Firefox Sync through the vault

**Files:**
- Modify: `background.js` (`loadPasskeys`, `loadStore`, `saveStore`, `migrateStore` call, `hasPasskey`, message handler)
- Modify: `sync.js` (`loadSyncSettings`, `setSyncState`, `getSyncSettings`, `saveSyncSettings`, `disableSync`, `syncNow`, startup)
- Modify: `firefox-sync.js` (same functions with `Fx`, `storage.onChanged` handler, startup)
- Test: `tests/vault.test.js` (add integration tests loading all background scripts from `manifest.json`)

**Interfaces:**
- Consumes: `Vault` from Task 1.
- Produces runtime message actions (extension pages only, behind the existing `sender.url` check):
  - `vault-status` → `Vault.status()`
  - `vault-unlock {password}` → `{ ok: true }` or `{ error: 'wrong-password'|'locked'|... }`
  - `vault-lock` → `{ ok: true }`
  - `vault-set-password {password, currentPassword?}`, `vault-remove-password {currentPassword}`, `vault-reset`, `vault-set-autolock {minutes}` → `{ ok: true }` or `{ error: code }`
- `webauthn-check` while locked → `{ found: false, locked: true }`.
- `list-passkeys`, `delete-passkey` move behind the `sender.url` check; while locked they return `{ error: 'locked' }`. Same for `import-passkeys`, `sync-*`, `fxsync-*`.
- Function `onVaultUnlocked()` in `background.js`: merges `Vault.plainLeftovers()` into the vault (`mergeStores` for passkeys/deletions; sync settings/state only if the vault has none), calls `Vault.clearPlainLeftovers()`, runs `migrateStore()`, then `syncNow()` and `fxSyncNow()`.

- [ ] **Step 1: Write failing tests** (harness loads all manifest background scripts):
  - `sign-in works after unlock`: create passkey, `setPassword`, restart, `webauthn-check` → `{ locked: true }`; `webauthn-get` → `{ error: { name: 'NotAllowedError' } }` with the new `errorLocked` message (`handleGet`/`handleCreate` turn the vault's `locked` error into that DOMException); after `vault-unlock` → `webauthn-get` succeeds and counter increments inside the vault.
  - `extension actions report locked`: while locked `list-passkeys`, `import-passkeys`, `sync-save-settings` return `{ error: 'locked' }`; raw storage unchanged.
  - `content scripts cannot list passkeys`: `list-passkeys` with a non-extension `sender.url` returns `undefined`.
  - `sync waits while locked and runs after unlock`: fake `fetch` counts calls; with Nextcloud sync configured, lock, fire the sync interval and a foreign `storage.sync` change → 0 fetch calls and no `storage.sync.set`; unlock → sync runs once per backend.
  - `leftover plain keys are merged and removed on unlock`: locked vault + plain `passkeys` with an extra passkey (simulates 1.2.x after downgrade) → after unlock the vault has both passkeys, raw storage has no plain `passkeys`.
- [ ] **Step 2:** Run → fails.
- [ ] **Step 3:** Replace every `browser.storage.local` access to a sensitive key with `Vault.get/set/remove`; `syncNow`/`fxSyncNow` return early when `Vault.status().mode === 'locked'` and set a module flag `syncPendingUnlock`/`fxSyncPendingUnlock` (the `storage.sync` listener sets it too). Register `Vault.addListener` to call `onVaultUnlocked` on `unlocked`. Await `Vault.ready` before the startup sync timers. Call `Vault.touch()` in `handleGet`, `handleCreate` and `list-passkeys`.
- [ ] **Step 4:** Run `node tests/vault.test.js`, `node tests/rpid.test.js`, `node tests/upgrade.test.js` → all pass.
- [ ] **Step 5:** Commit `feat(vault): keep passkeys and sync settings in the vault`.

### Task 3: Unlock from a web page

**Files:**
- Create: `unlock/unlock.html`, `unlock/unlock.js`, `unlock/unlock.css` (reuse popup look)
- Modify: `background.js` (new `vault-request-unlock` handler for content scripts), `content-script.js` (locked dialog), `injected.js` (send `mediation` with the request)
- Test: `tests/vault.test.js` (background part with fake `browser.windows`/`browser.tabs`)

**Interfaces:**
- Consumes: `Vault`, `webauthn-check` `{ locked: true }` from Task 2.
- Produces:
  - Content-script message `vault-request-unlock {hostname}` → `Promise<{ unlocked: boolean }>`; resolves `true` when the vault unlocks, `false` when the unlock window/tab is closed first.
  - `requestUnlock(hostname): Promise<boolean>` in `background.js`: one shared pending promise; opens `unlock/unlock.html?site=<hostname>` via `browser.windows.create({ type: 'popup', url, width: 380, height: 300 })`, or `browser.tabs.create({ url })` when `browser.windows` is undefined; a second call while pending focuses the existing window/tab and returns the same promise; listens to `windows.onRemoved`/`tabs.onRemoved`.
  - Injected request message gets `mediation: options.mediation || null`.
- Content-script flow when `check.locked`: if `mediation === 'conditional'` → respond passthrough. Otherwise show the locked dialog (title "Passkey manager is locked", text naming the site, buttons "Use another method" and "Unlock"; same trusted-click / arming / closed-shadow rules as the confirm dialog). "Use another method", Escape, page interference → passthrough. "Unlock" → `vault-request-unlock`; `false` → passthrough; `true` → restart the normal flow (check, confirm dialog). `create` while locked uses the same dialog; passthrough for create means `originalCreate` — add the `passthrough` handling for create to `injected.js` (store options in the pending entry like `get`).
- `unlock.js`: password form → `vault-unlock`; on success `window.close()`; shows "wrong password" inline; shows the site from `?site=` via `textContent`.

- [ ] **Step 1: Write failing tests**:
  - `concurrent unlock requests share one window`: two `vault-request-unlock` calls → `windows.create` called once; after `vault-unlock` both resolve `{ unlocked: true }`.
  - `closing the unlock window resolves false`: fire `windows.onRemoved` with that id → `{ unlocked: false }`, a new request opens a new window.
  - `android fallback uses a tab`: harness without `browser.windows` → `tabs.create` called with the unlock URL; `tabs.onRemoved` → `false`.
- [ ] **Step 2:** Run → fails.
- [ ] **Step 3:** Implement background part, unlock page, content-script dialog and injected passthrough for create.
- [ ] **Step 4:** Run all three test files → pass; `node --check` on `content-script.js`, `injected.js`, `unlock/unlock.js`.
- [ ] **Step 5:** Commit `feat(vault): unlock from the page through an add-on window`.

### Task 4: Popup, settings page, texts and README

**Files:**
- Modify: `popup/popup.html`, `popup/popup.js`, `popup/popup.css`
- Modify: `backup/backup.html`, `backup/backup.js`, `backup/backup.css`
- Modify: `_locales/de/messages.json`, `_locales/en/messages.json`, `_locales/fr/messages.json`
- Modify: `README.md`

**Interfaces:**
- Consumes: the `vault-*` actions from Task 2.
- Popup: on load `vault-status`; `locked` → password form + "Unlock" (`vault-unlock`), then list; `unlocked` → list plus footer button "Lock" (`vault-lock`, then show the locked form). `plain` → as today.
- Backup page: new first section "Master password":
  - `plain`: password + confirm + "Set password" (`vault-set-password`), warning that a forgotten password cannot be recovered and only sync/backup can restore data.
  - `unlocked`: change (current, new, confirm), remove (current), auto-lock `<select>` (never / 5 / 15 / 60 min → `vault-set-autolock`), "Lock now".
  - `locked`: unlock form, plus "Forgot password? Reset" with `confirm()`-style in-page confirmation text that all local passkeys and sync settings are deleted (sync data on the server is kept) → `vault-reset`.
  - Other sections (sync, export, import) are disabled with the hint "Unlock first" while locked; re-render on status change.
- README: section on the master password, what it protects and what not, the IndexedDB leftover note from the spec.

- [ ] **Step 1:** Add all new message keys to all three locale files (same keys, translated). Check with `node -e` that the three files have identical key sets.
- [ ] **Step 2:** Implement popup and backup page.
- [ ] **Step 3:** Verify: run all tests; load the add-on with a stub harness or `web-ext lint` if available (`npx web-ext lint --ignore-files "tests/**" "docs/**"`), expect no errors.
- [ ] **Step 4:** Commit `feat(vault): add master password settings and unlock to the UI`.
