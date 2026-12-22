[![Install](https://img.shields.io/badge/Install-Firefox_Addon-FF7139?style=for-the-badge&logo=firefox)](https://addons.mozilla.org/de/firefox/addon/linux-passkey-manager/)

# Linux Passkey Manager

A Firefox add-on that creates and stores passkeys (WebAuthn) locally, for systems like Linux where Firefox has no built-in passkey manager.

## Features

- Create and use passkeys on any website, without a hardware security key
- Passkeys are stored in the add-on's local storage (ECDSA P-256 / ES256)
- Sync across PCs through Firefox Sync or Nextcloud, encrypted with a password of your choice
- Optional master password that encrypts your passkeys and sync settings in the browser
- Export and import encrypted backup files
- Available in English, German and French

## How it works

The add-on replaces `navigator.credentials.create()` and `navigator.credentials.get()` on websites. When a site asks for a passkey, the add-on creates a key pair or signs the request in its background script and returns a regular `PublicKeyCredential` to the site. When you sign in on a site without a stored passkey, the browser's own flow is used.

The add-on identifies itself to websites with the AAGUID `e3379e58-a9a8-4cd7-a6f5-e754a22fe799`.

## Sync and backup

Open the add-on popup and choose **Backup & sync**.

- **Firefox Sync**: sign in to Firefox Sync on every PC and turn on "Add-ons" in its settings. Then enter the same sync password on every PC. Room for about 80 passkeys.
- **Nextcloud**: enter the Nextcloud address, user name, an app password and a sync password.
- **Backup file**: export your passkeys to a file encrypted with a password, and import it again later.

Backups and synced data contain your private keys. Keep the password safe.

## Master password

You can protect the add-on with a master password under **Backup & sync**. It is optional; without it everything works as before.

- **What it protects**: your passkeys (including private keys), the Nextcloud and Firefox Sync settings and their state. They are encrypted with AES-256-GCM, using a key derived from your password with PBKDF2, and are no longer readable in the profile's storage.
- **How it works**: after a browser start the add-on is locked. When a site asks for a passkey, a small window asks for the password. You can also unlock in the popup, lock again at any time, and choose an automatic lock after 5, 15 or 60 minutes (or never). While locked, the add-on does not tell websites which sites have passkeys, and sync does not run.
- **No recovery**: a forgotten password cannot be recovered. **Forgot password? Reset** deletes all local passkeys and sync settings. Data already on the sync server or in Firefox Sync is kept, and only a sync or a backup file can bring your passkeys back.
- **What it does not protect**: while the add-on is unlocked, the decrypted keys are in the memory of its background page, so it does not defend against malware running as your user. Backup files and synced data have their own passwords and are not affected.
- **Leftovers on disk**: Firefox keeps `storage.local` in an IndexedDB database. Plain values written before you set the password may stay in free database pages until Firefox compacts the database. If that matters, set the password before you add passkeys, or create a fresh profile.

## Development

Load the add-on temporarily: open `about:debugging#/runtime/this-firefox`, choose **Load Temporary Add-on** and select `manifest.json`.

Lint it like the CI does:

```sh
npx web-ext lint --source-dir . --ignore-files ".github/**" "generate-icons.js" "dist/**" "tests/**"
```

Check that every released version still upgrades to the current code without losing passkeys (needs the Git tags):

```sh
node tests/upgrade.test.js
```

## License

[MIT](LICENSE)
