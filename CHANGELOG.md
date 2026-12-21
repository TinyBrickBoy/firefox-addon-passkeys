# Changelog

All notable changes to Linux Passkey Manager.

## 1.2.5 – 2026-12-21

### Bug fixes

- Report a platform authenticator so google.com offers passkeys ([#21](https://github.com/TinyBrickBoy/firefox-addon-passkeys/pull/21), see [#19](https://github.com/TinyBrickBoy/firefox-addon-passkeys/issues/19))
- Validate rpId when signing in ([#20](https://github.com/TinyBrickBoy/firefox-addon-passkeys/pull/20))
- Ignore scripted clicks on the confirm dialog ([#22](https://github.com/TinyBrickBoy/firefox-addon-passkeys/pull/22))

[All changes since 1.2.4](https://github.com/TinyBrickBoy/firefox-addon-passkeys/compare/1.2.4...1.2.5)

## 1.2.4 – 2026-10-21

### Bug fixes

- Respect excludeCredentials when creating a passkey ([#17](https://github.com/TinyBrickBoy/firefox-addon-passkeys/pull/17), fixes [#16](https://github.com/TinyBrickBoy/firefox-addon-passkeys/issues/16))
- Ignore excluded credentials with an unknown type ([#17](https://github.com/TinyBrickBoy/firefox-addon-passkeys/pull/17))

[All changes since 1.2.3](https://github.com/TinyBrickBoy/firefox-addon-passkeys/compare/1.2.3...1.2.4)

## 1.2.3 – 2026-10-20

### Bug fixes

- Use an own AAGUID instead of all zeros ([#14](https://github.com/TinyBrickBoy/firefox-addon-passkeys/pull/14), fixes [#13](https://github.com/TinyBrickBoy/firefox-addon-passkeys/issues/13))
- Migrate passkeys stored by older versions ([#15](https://github.com/TinyBrickBoy/firefox-addon-passkeys/pull/15))

[All changes since 1.2.2](https://github.com/TinyBrickBoy/firefox-addon-passkeys/compare/1.2.2...1.2.3)

## 1.2.2 – 2026-10-20

### Bug fixes

- Apply CodeRabbit auto-fixes ([#10](https://github.com/TinyBrickBoy/firefox-addon-passkeys/pull/10))
- Return the public key from getPublicKey() ([#12](https://github.com/TinyBrickBoy/firefox-addon-passkeys/pull/12), fixes [#11](https://github.com/TinyBrickBoy/firefox-addon-passkeys/issues/11))

### Other changes

- Describe the add-on in the README ([#12](https://github.com/TinyBrickBoy/firefox-addon-passkeys/pull/12))

[All changes since 1.2.1](https://github.com/TinyBrickBoy/firefox-addon-passkeys/compare/1.2.1...1.2.2)

## 1.2.1 – 2026-10-18

### New features

- Sync passkeys through Firefox Sync ([#9](https://github.com/TinyBrickBoy/firefox-addon-passkeys/pull/9), fixes [#8](https://github.com/TinyBrickBoy/firefox-addon-passkeys/issues/8))

### Bug fixes

- Harden Firefox Sync and backup page wiring ([#9](https://github.com/TinyBrickBoy/firefox-addon-passkeys/pull/9))

[All changes since 1.2.0](https://github.com/TinyBrickBoy/firefox-addon-passkeys/compare/1.2.0...1.2.1)

## 1.2.0 – 2026-10-12

### New features

- Add encrypted backup and Nextcloud sync ([#7](https://github.com/TinyBrickBoy/firefox-addon-passkeys/pull/7))

### Bug fixes

- Show passkey modal above modal dialogs of the page ([#5](https://github.com/TinyBrickBoy/firefox-addon-passkeys/pull/5), fixes [#4](https://github.com/TinyBrickBoy/firefox-addon-passkeys/issues/4))

[All changes since 1.1.0](https://github.com/TinyBrickBoy/firefox-addon-passkeys/compare/1.1.0...1.2.0)

## 1.1.0 – 2026-09-21

### New features

- Add English and French translations ([#2](https://github.com/TinyBrickBoy/firefox-addon-passkeys/pull/2))

### Bug fixes

- Fix CI artifact packaging and release automation ([#3](https://github.com/TinyBrickBoy/firefox-addon-passkeys/pull/3))

## 1.0.0 – 2026-04-24

First version (not tagged).

### New features

- Create passkeys (WebAuthn) on websites and use them to sign in, without a hardware security key
- Store passkeys locally in the add-on (ECDSA P-256 / ES256)
- List and delete stored passkeys in the popup
