#!/usr/bin/env node
// Erzeugt die Release-Notes einer Version aus den Commits seit dem vorherigen
// Versions-Tag (Conventional Commits). Ohne Abhängigkeiten, braucht nur Node
// und git.
//
// Aufruf:
//   node .github/scripts/changelog.js <tag>                     Markdown-Abschnitt ausgeben
//   node .github/scripts/changelog.js <tag> --no-heading        ohne "## Version"-Überschrift (GitHub-Release)
//   node .github/scripts/changelog.js <tag> --update CHANGELOG.md   Abschnitt in die Datei eintragen
//   node .github/scripts/changelog.js <tag> --amo-metadata out.json  Metadaten für "web-ext sign --amo-metadata"
//
// Weitere Optionen:
//   --from <rev>        Startpunkt statt des vorherigen Tags
//   --format plain      Klartext ohne Links
//   --lang de           deutsche Überschriften (Standard: englisch)
//   --repo owner/name   für Links (Standard: GITHUB_REPOSITORY oder origin-URL)
//   --cwd <dir>         Git-Repository (Standard: aktuelles Verzeichnis)

'use strict';

const { execFileSync } = require('child_process');
const fs = require('fs');

const VERSION_TAG = /^v?(\d+)\.(\d+)\.(\d+)$/;

const TEXTS = {
  de: {
    breaking: 'Inkompatible Änderungen',
    feat: 'Neue Funktionen',
    fix: 'Fehlerbehebungen',
    other: 'Sonstiges',
    closes: 'behebt',
    refs: 'siehe',
    empty: 'Keine nennenswerten Änderungen.',
    compare: prev => `Alle Änderungen seit ${prev}`,
    intro: 'Alle nennenswerten Änderungen am Linux Passkey Manager.',
  },
  en: {
    breaking: 'Breaking changes',
    feat: 'New features',
    fix: 'Bug fixes',
    other: 'Other changes',
    closes: 'fixes',
    refs: 'see',
    empty: 'No notable changes.',
    compare: prev => `All changes since ${prev}`,
    intro: 'All notable changes to Linux Passkey Manager.',
  },
};

// Reihenfolge der Abschnitte
const GROUPS = ['breaking', 'feat', 'fix', 'other'];

// Typen, die in den Release-Notes landen. Alles andere (chore, ci, style,
// test, build, ...) ist für Nutzer uninteressant.
const TYPE_GROUP = { feat: 'feat', fix: 'fix', perf: 'fix', docs: 'other', refactor: 'other', revert: 'other' };

function makeGit(cwd) {
  return (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

// ─── Versionen ──────────────────────────────────────────────────────────────

function parseVersion(tag) {
  const m = VERSION_TAG.exec(tag);
  return m ? m.slice(1).map(Number) : null;
}

function compareVersions(a, b) {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}

// Höchster Versions-Tag, der kleiner als die angegebene Version ist
function previousTag(tags, tag) {
  const current = parseVersion(tag);
  return tags
    .filter(t => parseVersion(t) && compareVersions(parseVersion(t), current) < 0)
    .sort((a, b) => compareVersions(parseVersion(b), parseVersion(a)))[0] || null;
}

// ─── Commits lesen ──────────────────────────────────────────────────────────

const FIELD = '\x1f';
const RECORD = '\x1e';
const LOG_FORMAT = ['%H', '%P', '%s', '%b'].join('%x1f') + '%x1e';

function parseLog(text) {
  return text.split(RECORD)
    .map(r => r.replace(/^\n+/, ''))
    .filter(r => r.trim())
    .map(r => {
      const [hash, parents, subject, body = ''] = r.split(FIELD);
      return { hash, parents: parents.split(' ').filter(Boolean), subject: subject.trim(), body: body.trim() };
    });
}

function readCommits(git, from, to) {
  return parseLog(git('log', '--format=' + LOG_FORMAT, from ? `${from}..${to}` : to));
}

// Ordnet jedem Commit die Nummer des Pull-Requests zu, mit dem er auf main kam.
// Merge-Commit "Merge pull request #N": alle Commits aus dem zweiten Elternteil,
// die im ersten noch nicht enthalten waren.
function pullRequests(commits, git) {
  const pr = new Map();
  for (const c of commits) {
    const m = /^Merge pull request #(\d+)/.exec(c.subject);
    if (!m || c.parents.length < 2) continue;
    const inner = git('rev-list', `${c.parents[0]}..${c.parents[1]}`).split('\n').filter(Boolean);
    for (const hash of inner) if (!pr.has(hash)) pr.set(hash, Number(m[1]));
  }
  return pr;
}

// ─── Commits einordnen ──────────────────────────────────────────────────────

const CONVENTIONAL = /^(\w+)(?:\(([^)]*)\))?(!)?:\s*(.+)$/;

function classify(commit) {
  let subject = commit.subject;
  let pr = null;
  // Squash-Merge: "fix: etwas (#12)"
  const squash = /\s*\(#(\d+)\)$/.exec(subject);
  if (squash) {
    pr = Number(squash[1]);
    subject = subject.slice(0, squash.index);
  }

  const m = CONVENTIONAL.exec(subject);
  let type, scope = null, description, breaking = false;
  if (m) {
    type = m[1].toLowerCase();
    scope = m[2] || null;
    breaking = Boolean(m[3]);
    description = m[4];
  } else {
    // Ältere Commits ohne Typ grob anhand des ersten Worts einordnen
    type = /^(add|added|create|support)\b/i.test(subject) ? 'feat'
      : /^(fix|fixed|fixes)\b/i.test(subject) ? 'fix'
        : 'other';
    description = subject;
  }

  const note = /(?:^|\n)BREAKING[ -]CHANGE:\s*([\s\S]+?)(?=\n\s*\n|$)/.exec(commit.body);
  if (note) breaking = true;

  return {
    type, scope, breaking, pr,
    description: description.charAt(0).toUpperCase() + description.slice(1),
    breakingNote: note ? note[1].replace(/\s*\n\s*/g, ' ').trim() : null,
  };
}

function isNoise(commit, info) {
  if (commit.parents.length > 1) return true;
  if (/^chore(\(.*\))?: bump version/i.test(commit.subject)) return true;
  if (info.breaking) return false;
  if (info.type === 'other') return false;
  return !(info.type in TYPE_GROUP);
}

// "Closes #16", "Fixes #3, #4", "Refs #19" aus dem Commit-Text
function issueRefs(body) {
  const refs = [];
  const re = /\b(close[sd]?|fix(?:e[sd])?|resolve[sd]?|refs?|see|related to)\b:?\s+((?:#\d+(?:\s*,\s*|\s+and\s+|\s+)?)+)/gi;
  let m;
  while ((m = re.exec(body))) {
    const kind = /^(refs?|see|related)/i.test(m[1]) ? 'refs' : 'closes';
    for (const n of m[2].match(/\d+/g)) refs.push({ kind, number: Number(n) });
  }
  return refs;
}

// Fasst die Commits zu Einträgen pro Abschnitt zusammen
function collect(commits, prMap = new Map()) {
  const groups = { breaking: [], feat: [], fix: [], other: [] };
  const seen = new Map();
  // git log liefert neueste zuerst; ältere zuerst lesen sich besser
  for (const commit of [...commits].reverse()) {
    const info = classify(commit);
    if (isNoise(commit, info)) continue;
    const group = info.breaking ? 'breaking' : (TYPE_GROUP[info.type] || 'other');
    const text = (info.scope ? `**${info.scope}:** ` : '') +
      (info.breaking && info.breakingNote ? `${info.description}. ${info.breakingNote}` : info.description);
    const pr = info.pr || prMap.get(commit.hash) || null;
    const issues = issueRefs(commit.body).filter(r => r.number !== pr);

    // Gleicher Text mehrfach (z. B. Commit und Nachbesserung): zusammenlegen
    const key = group + '\n' + text.toLowerCase();
    if (seen.has(key)) {
      const entry = seen.get(key);
      if (pr && !entry.prs.includes(pr)) entry.prs.push(pr);
      for (const r of issues) if (!entry.issues.some(i => i.number === r.number)) entry.issues.push(r);
      continue;
    }
    const entry = { text, prs: pr ? [pr] : [], issues };
    seen.set(key, entry);
    groups[group].push(entry);
  }
  return groups;
}

// ─── Ausgabe ────────────────────────────────────────────────────────────────

function refList(entry, { repo, plain, t }) {
  const link = (n, kind) => plain || !repo ? `#${n}` : `[#${n}](https://github.com/${repo}/${kind}/${n})`;
  const parts = entry.prs.map(n => link(n, 'pull'));
  for (const kind of ['closes', 'refs']) {
    const nums = entry.issues.filter(i => i.kind === kind).map(i => link(i.number, 'issues'));
    if (nums.length) parts.push(`${t[kind]} ${nums.join(', ')}`);
  }
  return parts.length ? ` (${parts.join(', ')})` : '';
}

function render(groups, opts) {
  const { version, date, prev, repo, heading = true, plain = false, lang = 'en' } = opts;
  const t = TEXTS[lang];
  const out = [];
  if (heading) out.push(plain ? `${version}${date ? ` (${date})` : ''}` : `## ${version}${date ? ` – ${date}` : ''}`, '');
  let any = false;
  for (const g of GROUPS) {
    if (!groups[g].length) continue;
    any = true;
    out.push(plain ? `${t[g]}:` : `### ${t[g]}`);
    if (!plain) out.push('');
    for (const entry of groups[g]) {
      const text = plain ? entry.text.replace(/\*\*/g, '') : entry.text;
      out.push(`- ${text}${refList(entry, { repo, plain, t })}`);
    }
    out.push('');
  }
  if (!any) out.push(t.empty, '');
  if (!plain && prev && repo) {
    const tag = opts.tag || version;
    out.push(`[${t.compare(prev)}](https://github.com/${repo}/compare/${prev}...${tag})`, '');
  }
  return out.join('\n').replace(/\n+$/, '\n');
}

// Trägt einen Abschnitt in CHANGELOG.md ein. Gibt es die Version schon, wird
// sie ersetzt, sonst kommt sie über die bisher neueste Version.
function updateChangelog(existing, section, version, lang = 'en') {
  const header = `# Changelog\n\n${TEXTS[lang].intro}\n`;
  let text = existing && existing.trim() ? existing : header;
  const sections = text.split(/^(?=## )/m);
  const head = sections[0].startsWith('## ') ? header + '\n' : sections.shift();
  const isVersion = s => new RegExp(`^## \\[?${version.replace(/\./g, '\\.')}\\b`).test(s);
  const body = section.replace(/\n*$/, '\n\n');
  const idx = sections.findIndex(isVersion);
  if (idx >= 0) sections[idx] = body;
  else sections.unshift(body);
  return (head.replace(/\n*$/, '\n\n') + sections.join('')).replace(/\n+$/, '\n');
}

// Metadaten für die AMO-API (PUT /addons/addon/<guid>/): Release-Notes der
// neuen Version. Standardsprache der Release-Notes ist bei AMO fest en-US.
function amoMetadata(groups, opts) {
  return {
    version: {
      release_notes: {
        'en-US': render(groups, { ...opts, heading: false, plain: true, lang: 'en' }).trim(),
      },
    },
  };
}

// ─── Kommandozeile ──────────────────────────────────────────────────────────

function repoFromGit(git) {
  if (process.env.GITHUB_REPOSITORY) return process.env.GITHUB_REPOSITORY;
  try {
    const url = git('remote', 'get-url', 'origin').trim();
    const m = /github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?$/.exec(url);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

function parseArgs(argv) {
  const opts = { heading: true };
  const flags = { '--from': 'from', '--format': 'format', '--lang': 'lang', '--repo': 'repo', '--update': 'update', '--amo-metadata': 'amo', '--cwd': 'cwd', '--date': 'date' };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--no-heading') opts.heading = false;
    else if (flags[arg]) opts[flags[arg]] = argv[++i];
    else if (arg.startsWith('--')) throw new Error(`Unbekannte Option ${arg}`);
    else opts.tag = arg;
  }
  if (!opts.tag) throw new Error('Aufruf: changelog.js <tag> [--from <rev>] [--no-heading] [--update CHANGELOG.md] [--amo-metadata datei.json]');
  if (!parseVersion(opts.tag)) throw new Error(`${opts.tag} ist kein Versions-Tag wie 1.2.3`);
  return opts;
}

function main(argv) {
  const opts = parseArgs(argv);
  const git = makeGit(opts.cwd || process.cwd());
  const tags = git('tag', '-l').split('\n').filter(t => parseVersion(t));
  const prev = opts.from === undefined ? previousTag(tags, opts.tag) : opts.from;
  const commits = readCommits(git, prev, opts.tag);
  const groups = collect(commits, pullRequests(commits, git));
  const renderOpts = {
    tag: opts.tag,
    version: opts.tag.replace(/^v/, ''),
    date: opts.date || git('log', '-1', '--format=%cs', opts.tag).trim(),
    // Vergleichslink nur zwischen Tags, nicht zu einem beliebigen Startpunkt
    prev: prev && parseVersion(prev) ? prev : null,
    repo: opts.repo || repoFromGit(git),
    heading: opts.heading,
    plain: opts.format === 'plain',
    lang: opts.lang || 'en',
  };

  if (opts.amo) {
    fs.writeFileSync(opts.amo, JSON.stringify(amoMetadata(groups, renderOpts), null, 2) + '\n');
    return;
  }
  const section = render(groups, renderOpts);
  if (opts.update) {
    const existing = fs.existsSync(opts.update) ? fs.readFileSync(opts.update, 'utf8') : '';
    fs.writeFileSync(opts.update, updateChangelog(existing, render(groups, { ...renderOpts, heading: true }), renderOpts.version, renderOpts.lang));
    return;
  }
  process.stdout.write(section);
}

module.exports = { parseLog, classify, issueRefs, collect, render, updateChangelog, amoMetadata, previousTag, pullRequests, readCommits, makeGit, LOG_FORMAT };

if (require.main === module) {
  try {
    main(process.argv.slice(2));
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
