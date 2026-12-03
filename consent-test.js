// OneTrust consent test for ajc.com GTM ad tags (GTM-WT4CBT7)
//
// Runs the same page twice in a fresh browser each time:
//   1. Opted IN  (OneTrust.AllowAll)
//   2. Opted OUT (OneTrust.RejectAll)
// and records which ad / marketing hosts get called in each run.
//
// Usage:
//   node consent-test.js
//   node consent-test.js --url https://www.ajc.com/sports/ --wait 40
//   node consent-test.js --headed        (watch the browser)

const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

// ---------- settings ----------
const args = process.argv.slice(2);
const arg = (name, def) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : def;
};
const URL_TO_TEST = arg('--url', 'https://www.ajc.com/');
const WAIT_SECONDS = Number(arg('--wait', '20')); // Meta 30s/60s timer tags need --wait 65
const HEADED = args.includes('--headed');

// Hosts for the GTM tags that should now wait for Targeting consent.
// Matched as "host ends with" so subdomains count.
const GATED = {
  'Meta / Facebook': ['facebook.com', 'facebook.net'],
  'TikTok': ['analytics.tiktok.com'],
  'Reddit': ['reddit.com', 'redditstatic.com'],
  'Twitter / X': ['ads-twitter.com', 'analytics.twitter.com', 't.co'],
  'MNTN': ['mountain.com'],
  'Rockerbox': ['getrockerbox.com', 'rkdms.com'],
  'Zeta': ['rezync.com'],
  'LinkedIn': ['licdn.com', 'ads.linkedin.com'],
  'UP (pixel.ad)': ['pixel.ad'],
  'Effectv (TVSquared)': ['tvsquared.com'],
  'Veritonic': ['veritonic.com'],
  'Google Ads': ['googleadservices.com', 'googleads.g.doubleclick.net'],
};

// Hosts for GTM tags we already know are NOT gated yet.
// Shown separately so they don't count as failures.
const KNOWN_UNGATED = {
  'Floodlight (some tags)': ['fls.doubleclick.net'],
  'Pressboard': ['studiostack.com'],
};

// ---------- helpers ----------
const matches = (host, list) => list.some(d => host === d || host.endsWith('.' + d));

function groupHits(hosts, groups) {
  const out = {};
  for (const [name, list] of Object.entries(groups)) {
    out[name] = [...hosts].filter(h => matches(h, list)).sort();
  }
  return out;
}

const SHOT_DIR = path.join(__dirname, 'screenshots');
fs.mkdirSync(SHOT_DIR, { recursive: true });

async function runOnce(mode) {
  const browser = await chromium.launch({ headless: !HEADED });
  // fresh cookies every run; a normal desktop Chrome user agent
  const context = await browser.newContext({
    viewport: { width: 1366, height: 900 },
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  });
  const page = await context.newPage();

  // Step 1: load the page and set consent through OneTrust
  const resp = await page.goto(URL_TO_TEST, { waitUntil: 'domcontentloaded', timeout: 60000 });
  try {
    await page.waitForFunction(() => window.OneTrust && typeof window.OneTrust.AllowAll === 'function', null, { timeout: 30000 });
  } catch (_) {
    await page.screenshot({ path: path.join(SHOT_DIR, `blocked-${mode}.png`) });
    const title = await page.title();
    await browser.close();
    throw new Error(`OneTrust never loaded (HTTP ${resp ? resp.status() : '?'}, page title "${title}"). The site may be blocking this server. See screenshots/blocked-${mode}.png`);
  }
  await page.evaluate(m => (m === 'in' ? window.OneTrust.AllowAll() : window.OneTrust.RejectAll()), mode);
  await page.waitForTimeout(3000);

  // Step 2: reload with that consent saved, and record every request from here on
  const hosts = new Set();
  page.on('request', req => {
    try { hosts.add(new URL(req.url()).hostname); } catch (_) {}
  });
  await page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 });

  // scroll a bit so scroll/timer tags get a chance to fire
  for (let i = 0; i < 5; i++) {
    await page.mouse.wheel(0, 1500);
    await page.waitForTimeout(1000);
  }
  await page.waitForTimeout(Math.max(0, WAIT_SECONDS - 5) * 1000);

  const activeGroups = await page.evaluate(() => window.OnetrustActiveGroups || '(not set)');
  await page.screenshot({ path: path.join(SHOT_DIR, `opted-${mode}.png`) });
  await browser.close();
  return { hosts, activeGroups };
}

function printRun(label, run) {
  console.log(`\n=== ${label} ===`);
  console.log(`OnetrustActiveGroups: ${run.activeGroups}`);
  console.log(`Targeting (4xOT) active: ${String(run.activeGroups).includes('4xOT') ? 'YES' : 'NO'}`);
}

(async () => {
  console.log(`Testing ${URL_TO_TEST} (waiting ${WAIT_SECONDS}s per run)`);

  const optIn = await runOnce('in');
  printRun('OPTED IN', optIn);
  const optOut = await runOnce('out');
  printRun('OPTED OUT', optOut);

  const inGated = groupHits(optIn.hosts, GATED);
  const outGated = groupHits(optOut.hosts, GATED);
  const outUngated = groupHits(optOut.hosts, KNOWN_UNGATED);

  console.log('\n=== GATED AD TAGS (should fire opted in, should NOT fire opted out) ===');
  let failures = 0;
  const rows = [];
  for (const name of Object.keys(GATED)) {
    const firedIn = inGated[name].length > 0;
    const firedOut = outGated[name].length > 0;
    let result;
    if (firedOut) { result = 'FAIL (fired when opted out)'; failures++; }
    else if (firedIn) result = 'PASS';
    else result = 'not seen either way (may not load on this page)';
    rows.push({ tag: name, 'opted in': firedIn ? 'fired' : '-', 'opted out': firedOut ? 'fired' : '-', result });
    if (firedOut) console.log(`  ${name} hosts when opted out: ${outGated[name].join(', ')}`);
  }
  console.table(rows);

  console.log('\n=== KNOWN UNGATED (info only, expected to still fire) ===');
  for (const [name, list] of Object.entries(outUngated)) {
    console.log(`  ${name}: ${list.length ? 'fired when opted out' : 'not seen'}`);
  }

  // everything else that showed up opted in but went away opted out
  const dropped = [...optIn.hosts].filter(h => !optOut.hosts.has(h)).sort();
  console.log('\n=== Other hosts seen opted IN but NOT opted OUT ===');
  console.log(dropped.length ? '  ' + dropped.join('\n  ') : '  (none)');

  // save full host lists for reference
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const outFile = path.join(__dirname, `results-${stamp}.json`);
  fs.writeFileSync(outFile, JSON.stringify({
    url: URL_TO_TEST,
    waitSeconds: WAIT_SECONDS,
    optedIn: { activeGroups: optIn.activeGroups, hosts: [...optIn.hosts].sort() },
    optedOut: { activeGroups: optOut.activeGroups, hosts: [...optOut.hosts].sort() },
    results: rows,
  }, null, 2));

  console.log(`\nFull host lists saved to ${outFile}`);

  // On GitHub Actions, also write a results table to the run's summary page
  if (process.env.GITHUB_STEP_SUMMARY) {
    const md = [
      `## OneTrust consent test`,
      `**Page:** ${URL_TO_TEST}  `,
      `**Watched for:** ${WAIT_SECONDS}s per run`,
      ``,
      `| | OnetrustActiveGroups | Targeting (4xOT) |`,
      `|---|---|---|`,
      `| Opted in | \`${optIn.activeGroups}\` | ${String(optIn.activeGroups).includes('4xOT') ? 'on' : 'off'} |`,
      `| Opted out | \`${optOut.activeGroups}\` | ${String(optOut.activeGroups).includes('4xOT') ? 'on' : 'off'} |`,
      ``,
      `### Gated ad tags`,
      `| Tag | Opted in | Opted out | Result |`,
      `|---|---|---|---|`,
      ...rows.map(r => `| ${r.tag} | ${r['opted in']} | ${r['opted out']} | ${r.result.startsWith('FAIL') ? '❌ ' : r.result === 'PASS' ? '✅ ' : ''}${r.result} |`),
      ``,
      `### Known ungated (info only)`,
      ...Object.entries(outUngated).map(([n, l]) => `* ${n}: ${l.length ? 'fired when opted out' : 'not seen'}`),
      ``,
      failures ? `**${failures} gated tag group(s) fired when opted out.**` : `**No gated ad tags fired when opted out.**`,
      ``,
      `Full host lists and screenshots are in the run's Artifacts.`,
    ].join('\n');
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md + '\n');
  }
  console.log(failures ? `\n${failures} gated tag group(s) fired when opted out.` : '\nNo gated ad tags fired when opted out.');
  process.exit(failures ? 1 : 0);
})().catch(err => {
  console.error('Test failed to run:', err.message);
  process.exit(2);
});
