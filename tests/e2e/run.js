#!/usr/bin/env node
// Ende-zu-Ende-Tests: echtes Firefox, echtes Add-on, lokale Relying Party.
//
// Aufruf:
//   node tests/e2e/run.js [--addon <ordner>] [--headed] [--only <text>]
//                         [--firefox <pfad>] [--repo <git-ordner>]
//
//   --addon    Ordner des zu testenden Add-ons (Standard: Wurzel dieses Repos)
//   --repo     Git-Repository mit den Versions-Tags für die Migration
//              (Standard: das Repo von --addon, sonst dieses Repo)
//   --headed   Firefox sichtbar starten
//   --only     nur Szenarien, deren Name den Text enthält (mehrfach möglich)
//   --firefox  Pfad zu Firefox (Standard: FIREFOX_BIN oder firefox im PATH)

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { scenarios, Failure, Skip, UNTAGGED_NOTE } = require('./scenarios');

function parseArgs(argv) {
  const args = { addon: path.resolve(__dirname, '..', '..'), headed: false, only: [], firefox: null, repo: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => {
      if (i + 1 >= argv.length) throw new Error(`${arg} braucht einen Wert`);
      return argv[++i];
    };
    if (arg === '--addon') args.addon = path.resolve(value());
    else if (arg === '--repo') args.repo = path.resolve(value());
    else if (arg === '--headed') args.headed = true;
    else if (arg === '--only') args.only.push(value());
    else if (arg === '--firefox') args.firefox = value();
    else if (arg === '--help' || arg === '-h') {
      console.log(fs.readFileSync(__filename, 'utf8').split('\n').slice(1, 14).map(l => l.replace(/^\/\/ ?/, '')).join('\n'));
      process.exit(0);
    } else throw new Error('Unbekannte Option: ' + arg);
  }
  return args;
}

function gitRoot(dir) {
  try {
    return execFileSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch (err) {
    return null;
  }
}

function describeAddon(dir) {
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  let rev = '';
  try {
    rev = execFileSync('git', ['-C', dir, 'describe', '--tags', '--always', '--dirty'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const branch = execFileSync('git', ['-C', dir, 'rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    rev = ` (${branch} @ ${rev})`;
  } catch (err) {
    // kein Git-Checkout
  }
  return `${manifest.version}${rev}`;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!fs.existsSync(path.join(args.addon, 'manifest.json'))) {
    throw new Error('Keine manifest.json in ' + args.addon);
  }
  const ctx = {
    addonDir: args.addon,
    repo: args.repo || gitRoot(args.addon) || gitRoot(__dirname),
    headed: args.headed,
    firefox: args.firefox,
  };

  let list = scenarios(ctx);
  if (!list.some(s => s.name.startsWith('f.'))) {
    throw new Error(`Keine Versions-Tags in ${ctx.repo}, erst "git fetch --tags" ausführen`);
  }
  if (args.only.length) list = list.filter(s => args.only.some(o => s.name.includes(o)));

  console.log(`Add-on: ${ctx.addonDir} — Version ${describeAddon(ctx.addonDir)}`);
  console.log(`Tags aus: ${ctx.repo}`);
  console.log(`Firefox: ${args.headed ? 'sichtbar' : 'headless'}, ${list.length} Szenarien\n`);

  const started = Date.now();
  const results = [];
  for (const scenario of list) {
    const t0 = Date.now();
    const lines = [];
    console.log(`▶ ${scenario.name}`);
    let error = null;
    try {
      await scenario.run(ctx, line => { lines.push(line); console.log('    ✓ ' + line); });
    } catch (err) {
      error = err;
    }
    const seconds = ((Date.now() - t0) / 1000).toFixed(1);
    if (error instanceof Skip) {
      console.log(`  – übersprungen: ${error.message}\n`);
      results.push({ name: scenario.name, skipped: error.message, ok: true, seconds });
      continue;
    }
    if (error) {
      const msg = error instanceof Failure ? error.message : (error.stack || String(error));
      console.log(`  ✗ FEHLGESCHLAGEN (${seconds} s): ${msg}\n`);
    } else {
      console.log(`  ✓ bestanden (${seconds} s)\n`);
    }
    results.push({ name: scenario.name, ok: !error, seconds });
  }

  const failed = results.filter(r => !r.ok);
  const skipped = results.filter(r => r.skipped);
  console.log('─'.repeat(72));
  for (const r of results) {
    if (r.skipped) console.log(`SKIP  ${r.name}  (${r.skipped})`);
    else console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}  (${r.seconds} s)`);
  }
  console.log(`SKIP  ${UNTAGGED_NOTE}`);
  console.log('─'.repeat(72));
  const ran = results.length - skipped.length;
  console.log(`${ran - failed.length}/${ran} bestanden, ${skipped.length} übersprungen, `
    + `in ${((Date.now() - started) / 1000).toFixed(1)} s`);
  process.exitCode = failed.length ? 1 : 0;
}

main().catch(err => {
  console.error(err.stack || String(err));
  process.exitCode = 1;
});
