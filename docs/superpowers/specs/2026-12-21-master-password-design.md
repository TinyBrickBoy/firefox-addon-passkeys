# Master password for the passkey store (1.3.0)

## Intent

Users can set an optional master password. With it set, nothing sensitive
is stored in plain text in the Firefox profile any more: someone who gets the
profile or the disk cannot read private keys, which sites the user has
passkeys for, or the sync credentials. To use passkeys the user unlocks the
add-on once; it stays unlocked until Firefox closes, the auto-lock timer
expires, or the user locks it.

Threat model: protects data at rest (profile copied, disk stolen, backups of
the profile, other local users). It does not protect against malware running
as the user while the add-on is unlocked. Against someone at the unlocked PC
only the auto-lock helps.

## Goals

- Optional. Without a password everything behaves exactly as in 1.2.x
  (same storage layout, upgrade test keeps passing).
- With a password, these `storage.local` keys live only inside one encrypted
  blob: `passkeys`, `deletedPasskeys`, `syncSettings`, `syncState`,
  `fxSyncSettings`, `fxSyncState`.
- Unlock happens only in add-on UI (popup or a small add-on window), never in
  a web page: page scripts can read keystrokes even through a closed shadow
  root.
- Auto-lock after N minutes without use (setting: never / 5 / 15 / 60,
  default 15), plus a "Lock now" button. Always locked after a Firefox
  restart.
- Set, change and remove the password from the backup/settings page.
- Released as 1.3.0.

## Non-goals

- No password recovery. Forgotten password = local data gone; the user is
  warned and pointed at sync/backup.
- No unlock via OS keyring, fingerprint, etc.
- No protection while unlocked.
- No change to the backup file format or the sync formats (they are already
  encrypted with their own passwords).

## Anti-goals

- A locked add-on must not leak to web pages which sites have passkeys.
- A locked add-on must not lose or overwrite data (sync must not run against
  an empty store while locked).
- Pages must not be able to trigger the unlock window in a loop or without a
  real user click.

## Approaches considered

1. **Encrypted vault blob in `storage.local`, key in background memory
   (chosen).** All sensitive keys are serialized into one JSON object,
   encrypted with AES-GCM using a key derived via PBKDF2-SHA-256 (600 000
   iterations, random 16-byte salt) from the password. The MV2 background page
   is persistent, so the derived non-extractable `CryptoKey` and the decrypted
   state stay in memory until lock or Firefox exit. Reuses the primitives of
   `lib/backup-crypto.js`. Simple, every access already goes through a few
   functions (`loadStore`/`saveStore`, `loadSyncSettings`, …).
2. Encrypt only the private keys, keep metadata plain. Lets the add-on know
   "has a passkey for this site" while locked, but leaks the site list —
   contradicts "alles verschlüsselt". Rejected.
3. Random data key wrapped by the password key. Makes password change cheap,
   but re-encrypting the small blob is cheap anyway. Rejected as unneeded
   complexity.

## Design

### Storage

- Plain (no password): unchanged.
- With password, `storage.local` contains:
  - `vault`: `{ version: 1, kdf: { name, hash, iterations, salt }, cipher: { name, iv }, data }`
    where `data` decrypts to `{ passkeys, deletedPasskeys, syncSettings, syncState, fxSyncSettings, fxSyncState }`.
  - `lockSettings`: `{ autoLockMinutes }` (not secret, plain).
  - nothing else sensitive. The plain keys are removed when the vault is
    created.
- A fresh IV on every write. Writes are serialized through the existing
  `withStorageLock`.

### Vault module (`lib/vault.js`, loaded first in background)

- State: `mode` = `plain` | `locked` | `unlocked`; in-memory `key`, `salt`,
  `data` when unlocked.
- `get(keys)` / `set(items)` / `remove(keys)` with the same shape as
  `storage.local` for the sensitive keys. In plain mode they pass through to
  `storage.local`; unlocked they read/modify `data` and re-encrypt; locked
  they throw an error with `code: 'locked'`.
- `unlock(password)` (wrong password → `code: 'wrong-password'`), `lock()`,
  `reset()` (drops the vault and all local sensitive keys, back to plain
  mode with an empty store; does not touch Nextcloud or `storage.sync`, so a
  sync or backup can restore the data afterwards),
  `setPassword(newPassword, currentPassword?)` (plain → vault, or change),
  `removePassword(currentPassword)` (vault → plain).
- Every successful use (sign-in, create, popup open) resets the auto-lock
  timer. Lock clears key and data from memory and schedules nothing.
- Emits an internal event on lock/unlock so sync can react.

`background.js`, `sync.js` and `firefox-sync.js` use the vault instead of
`browser.storage.local` for the sensitive keys. Nothing else changes in
their logic. `migrateStore` runs on unlock when locked at startup.

### Leftover plain keys

On unlock (and right after `setPassword`), plain sensitive keys found next to
`vault` — e.g. written by 1.2.x after a downgrade — are merged into the vault
(`mergeStores` for passkeys/deletions; sync settings only if the vault has
none) and then removed from `storage.local`. *(Builder's call.)*

### Sync while locked

- `syncNow` / `fxSyncNow` return immediately while locked and record nothing
  (state lives in the vault).
- `storage.sync` changes from other PCs while locked set a "pending" flag;
  on unlock both syncs run once.

### Web page flow (`content-script.js` + background)

- `webauthn-check` while locked returns `{ locked: true }`.
- Locked + `get` with `mediation: 'conditional'`: passthrough to the browser,
  no UI (avoids popping up on every page load).
- Locked + modal `get` or `create`: the in-page dialog shows "Passkey manager
  is locked" with "Use another method" and "Unlock". "Use another method"
  (and Escape / closing the dialog) passes the request through to Firefox,
  exactly like "no passkey here" today, so security keys and other providers
  keep working. This reveals nothing to the page: the result is the same
  whether or not a passkey exists. *(Builder's call.)* A trusted click on "Unlock" sends
  `vault-request-unlock`; background opens `unlock/unlock.html` via
  `browser.windows.create({ type: 'popup' })` (one at a time; a second
  request focuses the existing window) and resolves when unlocked or the
  window closes. After unlock the normal flow continues (check, then the
  usual confirm dialog). Unlock window closed without unlocking → passthrough
  as above.
- Where `browser.windows` is missing (Firefox for Android), the unlock page
  opens in a new tab via `browser.tabs.create` instead, and the background
  tracks that tab the same way (resolve on unlock, give up when the tab is
  closed). *(Builder's call.)*
- `list-passkeys` and `delete-passkey` move behind the existing add-on-pages
  sender check (they are not used by the content script).

### UI

- **Popup**: when locked, shows a password field and "Unlock" instead of the
  list. When unlocked and a password is set, a "Lock" button in the footer.
- **Unlock window** (`unlock/unlock.html`): password field, "Unlock",
  "Cancel", names the requesting site. Closes itself on success.
- **Backup page** gets a "Master password" section at the top: set (password
  + confirm, min 8 chars), change (current + new + confirm), remove (current),
  auto-lock select, and while locked "Forgot password? Reset" with a clear
  confirmation that all local passkeys and sync settings are deleted.
  *(Reset: builder's call — without it a forgotten password locks the add-on
  for good.)* Export/import/sync settings show "unlock first" while
  locked.
- New strings in `_locales/de`, `en`, `fr`.

### Tests

- Existing `tests/upgrade.test.js` must pass unchanged (plain mode).
- New `tests/vault.test.js` (same vm harness): set password → storage holds
  no plain passkeys / sync settings; lock → get/create/check behave as
  specified and nothing decrypts; wrong password rejected; unlock → sign-in
  works; change and remove password round-trip; sync does not run while
  locked; auto-lock fires after the timeout (fake timers); reset returns to
  plain mode with an empty store; leftover plain keys are merged and
  removed on unlock.

### Known limitations (documented in README)

- Firefox stores `storage.local` in IndexedDB; plain values written before
  the password was set may stay in free database pages until Firefox
  compacts the database. The README recommends setting the password before
  adding passkeys or re-creating the profile if that matters.
- While unlocked, decrypted keys are in memory of the background page.

## Left to the builder

- Exact UI layout and CSS (follow the existing popup/backup styles).
- Whether `lib/vault.js` shares code with `lib/backup-crypto.js` or has its
  own small helpers.
- How the version is bumped: the release workflow writes the tag version into
  `manifest.json`, so tag `1.3.0` after merge.
