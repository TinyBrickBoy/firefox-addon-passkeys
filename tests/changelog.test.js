// Changelog-Test: Die Release-Notes werden aus den Commits zwischen zwei
// Versions-Tags erzeugt. Der Test baut dafür ein kleines Git-Repository mit
// Pull-Request-Merges, Squash-Merges und Versions-Tags.
//
// Aufruf: node tests/changelog.test.js

const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const SCRIPT = path.join(__dirname, '..', '.github', 'scripts', 'changelog.js');
const changelog = require(SCRIPT);

const errors = [];
const expect = (ok, what) => { console.log((ok ? 'ok   ' : 'FAIL ') + what); if (!ok) errors.push(what); };

// ─── Einzelne Funktionen ────────────────────────────────────────────────────

const c = (subject, body = '', parents = ['p']) => ({ hash: subject, parents, subject, body });

let info = changelog.classify(c('fix(sync): keep chunks'));
expect(info.type === 'fix' && info.scope === 'sync' && info.description === 'Keep chunks' && !info.breaking, 'classify: Typ, Scope und Beschreibung');
info = changelog.classify(c('feat!: drop old storage'));
expect(info.breaking, 'classify: "!" markiert inkompatible Änderung');
info = changelog.classify(c('refactor: new store', 'Details.\n\nBREAKING CHANGE: backups from 1.0 can no longer be\nimported.'));
expect(info.breaking && info.breakingNote === 'backups from 1.0 can no longer be imported.', 'classify: BREAKING CHANGE im Text');
info = changelog.classify(c('fix: something (#42)'));
expect(info.pr === 42 && info.description === 'Something', 'classify: PR-Nummer aus Squash-Merge');
info = changelog.classify(c('Add English translations'));
expect(info.type === 'feat', 'classify: alter Commit ohne Typ mit "Add" -> feat');

const refs = changelog.issueRefs('Text\n\nCloses #16\nRefs #19, #20\nFixes: #3');
expect(JSON.stringify(refs) === JSON.stringify([
  { kind: 'closes', number: 16 }, { kind: 'refs', number: 19 }, { kind: 'refs', number: 20 }, { kind: 'closes', number: 3 },
]), 'issueRefs: Closes, Refs mit mehreren Nummern, Fixes: ' + JSON.stringify(refs));
expect(changelog.issueRefs('Fixed 4 file(s) based on 1 failed check.').length === 0, 'issueRefs: "Fixed" ohne Nummer ist kein Verweis');

const groups = changelog.collect([
  c('Merge pull request #9 from a/b', '', ['x', 'y']),
  c('chore: bump version to 1.2.0'),
  c('ci: faster build'),
  c('test: more tests'),
  c('style: format'),
  c('docs: explain sync'),
  c('fix: second fix', 'Closes #8'),
  c('feat: first feature'),
].reverse());
expect(groups.feat.length === 1 && groups.fix.length === 1 && groups.other.length === 1 && groups.breaking.length === 0,
  'collect: Merges, Versionssprung, ci, test und style fallen weg');
expect(groups.feat[0].text === 'First feature' && groups.fix[0].issues[0].number === 8, 'collect: Text und Issue-Verweis');

const md = changelog.render(groups, { version: '1.2.0', date: '2026-01-02', prev: '1.1.0', repo: 'o/r' });
expect(md.startsWith('## 1.2.0 – 2026-01-02\n'), 'render: Überschrift mit Datum');
expect(md.includes('### New features\n\n- First feature\n'), 'render: Abschnitt New features');
expect(md.includes('- Second fix (fixes [#8](https://github.com/o/r/issues/8))'), 'render: Issue-Link');
expect(md.includes('[All changes since 1.1.0](https://github.com/o/r/compare/1.1.0...1.2.0)'), 'render: Vergleichslink');
const empty = changelog.render({ breaking: [], feat: [], fix: [], other: [] }, { version: '1.2.1', heading: false });
expect(empty.trim() === 'No notable changes.', 'render: leere Version');
const de = changelog.render(groups, { version: '1.2.0', lang: 'de' });
expect(de.includes('### Neue Funktionen') && de.includes('behebt #8'), 'render: --lang de');

expect(changelog.previousTag(['1.1.0', '1.2.0', 'v1.10.0', '1.9.9', 'foo'], '1.10.0') === '1.9.9', 'previousTag: sortiert nach Version, nicht als Text');
expect(changelog.previousTag(['1.1.0'], '1.1.0') === null, 'previousTag: erste Version hat keinen Vorgänger');

let file = changelog.updateChangelog('', '## 1.0.0 – 2026-01-01\n\n- a\n', '1.0.0');
file = changelog.updateChangelog(file, '## 1.1.0 – 2026-02-01\n\n- b\n', '1.1.0');
expect(file.startsWith('# Changelog\n') && file.indexOf('## 1.1.0') < file.indexOf('## 1.0.0'), 'updateChangelog: neue Version kommt nach oben');
const again = changelog.updateChangelog(file, '## 1.1.0 – 2026-02-01\n\n- c\n', '1.1.0');
expect(again.split('## 1.1.0').length === 2 && again.includes('- c\n') && !again.includes('- b\n'), 'updateChangelog: gleiche Version wird ersetzt statt doppelt eingetragen');

// ─── Echtes Git-Repository ──────────────────────────────────────────────────

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'changelog-test-'));
try {
  const env = { ...process.env, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 't@example.com', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  delete env.GITHUB_REPOSITORY;
  const git = (...args) => execFileSync('git', args, { cwd: dir, env, encoding: 'utf8' });
  let n = 0;
  const commit = (msg) => {
    fs.writeFileSync(path.join(dir, 'f.txt'), String(n++));
    git('add', 'f.txt');
    git('commit', '-q', '-m', msg);
  };
  const run = (...args) => execFileSync('node', [SCRIPT, ...args, '--cwd', dir, '--repo', 'o/r'], { env, encoding: 'utf8' });

  git('init', '-q', '-b', 'main');
  commit('feat: initial');
  git('tag', '1.0.0');

  // Pull-Request #3 mit zwei Commits, als Merge-Commit übernommen
  git('checkout', '-q', '-b', 'fix/thing');
  commit('fix: repair the thing\n\nCloses #2');
  commit('test: cover the thing');
  git('checkout', '-q', 'main');
  git('merge', '-q', '--no-ff', 'fix/thing', '-m', 'Merge pull request #3 from o/fix/thing\n\nfix: repair the thing');
  commit('chore: bump version to 1.0.0');
  // Squash-Merge
  commit('feat(popup): show a search field (#4)');
  commit('feat!: store passkeys in a new format\n\nBREAKING CHANGE: Downgrades to 1.0 are not possible.');
  git('tag', '1.1.0');
  commit('docs: after the release');

  const notes = run('1.1.0');
  expect(notes.includes('- Repair the thing ([#3](https://github.com/o/r/pull/3), fixes [#2](https://github.com/o/r/issues/2))'), 'git: Commit aus Merge-Commit bekommt PR-Nummer');
  expect(notes.includes('- **popup:** Show a search field ([#4](https://github.com/o/r/pull/4))'), 'git: Squash-Merge mit Scope');
  expect(notes.includes('### Breaking changes\n\n- Store passkeys in a new format. Downgrades to 1.0 are not possible.'), 'git: inkompatible Änderung eigener Abschnitt');
  expect(!/initial|bump|cover|after the release|Merge/.test(notes), 'git: nur Commits zwischen 1.0.0 und 1.1.0, ohne Rauschen');
  expect(notes.indexOf('Breaking changes') < notes.indexOf('New features'), 'git: inkompatible Änderungen stehen oben');

  const noHeading = run('1.1.0', '--no-heading');
  expect(!noHeading.startsWith('## '), 'git: --no-heading lässt die Überschrift weg');

  const changelogFile = path.join(dir, 'CHANGELOG.md');
  run('1.0.0', '--update', changelogFile);
  run('1.1.0', '--update', changelogFile);
  run('1.1.0', '--update', changelogFile);
  const text = fs.readFileSync(changelogFile, 'utf8');
  expect(text.indexOf('## 1.1.0') > 0 && text.indexOf('## 1.1.0') < text.indexOf('## 1.0.0') && text.split('## 1.1.0').length === 2,
    'git: --update trägt Versionen sortiert und nur einmal ein');

  const metaFile = path.join(dir, 'amo.json');
  run('1.1.0', '--amo-metadata', metaFile);
  const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
  const en = meta.version && meta.version.release_notes && meta.version.release_notes['en-US'];
  expect(typeof en === 'string' && en.includes('Bug fixes:\n- Repair the thing (#3, fixes #2)'), 'git: AMO-Notes auf Englisch als Klartext');
  expect(!/\]\(|https?:|\*\*/.test(en) && Object.keys(meta.version.release_notes).join() === 'en-US', 'git: AMO-Notes ohne Links und Markdown, nur en-US');
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}

process.exit(errors.length ? 1 : 0);
