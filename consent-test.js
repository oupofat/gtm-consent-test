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
// Pretend to be a visitor from a location, e.g. --geo us,ca for California.
// Uses OneTrust's geolocationResponse (set before its script runs) plus the otgeo test parameter.
const GEO = arg('--geo', '').trim().toLowerCase();
const pageUrl = () => {
  if (!GEO) return URL_TO_TEST;
  // keep the comma unencoded (otgeo=us,ca), the way OneTrust documents it
  const u = new URL(URL_TO_TEST);
  u.searchParams.delete('otgeo');
  const base = u.toString();
  return base + (base.includes('?') ? '&' : '?') + 'otgeo=' + GEO.replace(/[^a-z,]/g, '');
};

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
  if (GEO) {
    await context.addInitScript(geo => {
      const [country, state] = geo.split(',').map(x => (x || '').trim().toUpperCase());
      window.OneTrust = window.OneTrust || {};
      window.OneTrust.geolocationResponse = { countryCode: country, stateCode: state || '' };
    }, GEO);
  }
  const page = await context.newPage();

  // Step 1: load the page and set consent through OneTrust
  const resp = await page.goto(pageUrl(), { waitUntil: 'domcontentloaded', timeout: 60000 });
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

  // ajc.com is opt-out by default, so every tag already ran on that first page
  // view, before the choice. Note those cookies, then clear everything except
  // OneTrust's own consent cookies, so the cookie results below only show what
  // gets set AFTER the visitor's choice.
  const preChoice = (await context.cookies()).map(c => ({ name: c.name, domain: c.domain.replace(/^\./, '') }));
  const consentCookies = (await context.cookies()).filter(c => /^(Optanon|OneTrust)|^usprivacy$/i.test(c.name));
  await context.clearCookies();
  if (consentCookies.length) await context.addCookies(consentCookies);

  // Step 2: reload with that consent saved, and record every request from here on
  const hosts = new Set();
  const counts = {};
  const requests = []; // { url, host, frameUrl, inMainFrame }
  const analytics = []; // Amplitude and Google Analytics requests, decoded

  // Chrome's own record of which scripts were on the call stack for each request
  const urlFrames = {};
  const idFrames = {};
  const cdp = await context.newCDPSession(page);
  await cdp.send('Network.enable');
  cdp.on('Network.requestWillBeSent', p => {
    // a redirect keeps the same requestId, so it inherits the first hop's stack
    if (!idFrames[p.requestId]) idFrames[p.requestId] = initiatorFrames(p.initiator);
    if (idFrames[p.requestId].length && !urlFrames[p.request.url]) urlFrames[p.request.url] = idFrames[p.requestId];
  });

  page.on('request', req => {
    try {
      const h = new URL(req.url()).hostname;
      hosts.add(h);
      counts[h] = (counts[h] || 0) + 1;
      const frame = req.frame();
      const inMainFrame = frame === page.mainFrame();
      requests.push({ url: req.url(), host: h, frameUrl: inMainFrame ? '' : frame.url(), inMainFrame });
      const a = describeAnalytics(req, h);
      if (a) analytics.push(a);
    } catch (_) {}
  });
  await page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 });

  // scroll a bit so scroll/timer tags get a chance to fire
  for (let i = 0; i < 5; i++) {
    await page.mouse.wheel(0, 1500);
    await page.waitForTimeout(1000);
  }
  await page.waitForTimeout(Math.max(0, WAIT_SECONDS - 5) * 1000);

  const activeGroups = await page.evaluate(() => window.OnetrustActiveGroups || '(not set)');
  const signals = await readPrivacySignals(page);
  await page.screenshot({ path: path.join(SHOT_DIR, `opted-${mode}.png`) });
  // every cookie in this browser session, first party and third party
  const rawCookies = await context.cookies();
  const cookies = rawCookies.map(c => ({ name: c.name, domain: c.domain.replace(/^\./, '') }));
  const saved = readSavedConsent(rawCookies);
  await browser.close();
  const { loaders, wrappers } = attributeRequests(requests, urlFrames);
  return { hosts, counts, activeGroups, cookies, saved, signals, loaders, wrappers, analytics, preChoice };
}

// ---------- what loaded each request ----------
// Every script on the call stack when a request started (top first),
// from Chrome's initiator record. Falls back to the page that asked for it.
function initiatorFrames(init) {
  if (!init) return [];
  const frames = [];
  let stack = init.stack;
  while (stack) {
    for (const cf of stack.callFrames || []) {
      if (cf.url && !cf.url.startsWith('chrome-extension') && frames[frames.length - 1] !== cf.url) frames.push(cf.url);
    }
    stack = stack.parent;
  }
  if (!frames.length && init.url) frames.push(init.url);
  return frames;
}

const isFirstPartyUrl = u => {
  try { const h = new URL(u).hostname; return matches(h, FIRST_PARTY) || h.endsWith('arc-cdn.net'); } catch (_) { return false; }
};

// Scripts that wrap fetch / XHR / sendBeacon (error monitoring, ad wrappers)
// end up on top of the stack for requests to lots of unrelated hosts.
// Any script that's on top for 15+ different destination hosts, and isn't
// one of the known owners (GTM, GPT, Prebid...), is treated as a wrapper.
function findWrappers(requests, urlFrames) {
  const hostsByTop = {};
  for (const r of requests) {
    const frames = urlFrames[(r.url || '').split('#')[0]];
    if (!frames || frames.length < 2) continue;
    const top = frames[0];
    (hostsByTop[top] = hostsByTop[top] || new Set()).add(r.host);
  }
  return new Set(Object.entries(hostsByTop)
    .filter(([url, hs]) => hs.size >= 15 && !ROOT_LABELS.test(loaderName(url)))
    .map(([url]) => url));
}

// Pick the script that really sent a request: skip wrappers and the site's own
// files when a third party script is further down the stack.
function pickSender(frames, wrappers) {
  if (!frames || !frames.length) return '';
  const usable = frames.filter(u => !wrappers.has(u));
  return usable.find(u => !isFirstPartyUrl(u)) || usable[0] || frames[0];
}

// A readable name for the script or iframe that loaded something
function loaderName(url) {
  let u;
  try { u = new URL(url); } catch (_) { return url ? url.slice(0, 60) : 'unknown'; }
  const h = u.hostname, p = u.pathname.toLowerCase();
  if (h.endsWith('googletagmanager.com')) return p.includes('gtag') ? 'Google tag (gtag.js)' : 'Google Tag Manager';
  if (h === 'securepubads.g.doubleclick.net' || h.endsWith('googletagservices.com')) return 'Google Ad Manager (GPT)';
  if (h.endsWith('safeframe.googlesyndication.com') || h === 'tpc.googlesyndication.com' || p.includes('safeframe')) return 'Google ad creative (safeframe)';
  if (h.endsWith('googlesyndication.com') || h.endsWith('doubleclick.net')) return 'Google ads (' + h + ')';
  if (h.endsWith('aditude.io') || h.endsWith('aditude.cloud')) return 'Aditude (' + h + ')';
  if (/prebid|pbjs/.test(p) || /prebid/.test(h)) return 'Prebid (' + h + p.split('/').pop() + ')';
  if (h.endsWith('amazon-adsystem.com')) return 'Amazon ads (apstag)';
  if (h.endsWith('cookielaw.org') || h.endsWith('onetrust.com')) return 'OneTrust';
  if (matches(h, FIRST_PARTY) || h.endsWith('arc-cdn.net')) return 'AJC site code (' + (p.split('/').pop() || h) + ')';
  const file = u.pathname.split('/').pop();
  return file ? `${h}/${file.slice(0, 40)}` : h;
}

// Labels that mean we've reached the thing that owns the request
const ROOT_LABELS = /^(Google Tag Manager|Google tag|Google Ad Manager|Aditude|Prebid|Amazon ads|OneTrust|AJC site code)/;

// For each host, which loader its requests came in through
function attributeRequests(requests, urlFrames) {
  const strip = u => (u || '').split('#')[0];
  const wrappers = findWrappers(requests, urlFrames);
  const urlInitiator = {};
  for (const [url, frames] of Object.entries(urlFrames)) urlInitiator[strip(url)] = pickSender(frames, wrappers);
  const rootOf = (url) => {
    let cur = strip(url), last = '', hops = 0;
    while (cur && hops++ < 15) {
      const name = loaderName(cur);
      last = name;
      if (ROOT_LABELS.test(name)) return name;
      const parent = urlInitiator[cur];
      if (!parent || strip(parent) === cur) break;
      cur = strip(parent);
    }
    return last || 'unknown';
  };
  const byHost = {};
  for (const r of requests) {
    let via;
    if (!r.inMainFrame) {
      via = r.frameUrl && r.frameUrl !== 'about:blank' ? 'iframe: ' + rootOf(r.frameUrl) : 'iframe (blank, ad slot or sync)';
    } else {
      const direct = urlInitiator[strip(r.url)];
      if (!direct) via = 'page (no script recorded)';
      else {
        // show the owner, plus the script that actually sent it when that's different
        const root = rootOf(direct), directName = loaderName(strip(direct));
        via = directName === root ? root : `${root} > ${directName}`;
      }
    }
    byHost[r.host] = byHost[r.host] || {};
    byHost[r.host][via] = (byHost[r.host][via] || 0) + 1;
  }
  // describe each wrapper: what it is, what loaded it, how many hosts it sat in front of
  const wrapperInfo = [...wrappers].map(url => ({
    script: url.split('?')[0],
    name: loaderName(url),
    loadedBy: rootOf(urlInitiator[strip(url)] || ''),
  }));
  return { loaders: byHost, wrappers: wrapperInfo };
}

// Top loaders for a set of hosts, as "Google Ad Manager (GPT) 120, iframe: ... 4"
function topLoaders(loaders, hosts, n = 2) {
  const total = {};
  for (const h of hosts) for (const [via, c] of Object.entries(loaders[h] || {})) total[via] = (total[via] || 0) + c;
  return Object.entries(total).sort((a, b) => b[1] - a[1]).slice(0, n).map(([via, c]) => `${via} (${c})`).join('; ') || 'unknown';
}

// ---------- privacy signals the ad stack can read ----------
async function readPrivacySignals(page) {
  return page.evaluate(async () => {
    const call = (fn, args) => new Promise(resolve => {
      let done = false;
      try {
        fn(...args, (data, ok) => { done = true; resolve({ data, ok }); });
      } catch (e) { resolve({ error: String(e) }); }
      setTimeout(() => { if (!done) resolve({ timeout: true }); }, 3000);
    });
    const out = {};
    out.usp = typeof window.__uspapi === 'function' ? await call(window.__uspapi, ['getUSPData', 1]) : null;
    out.gpp = typeof window.__gpp === 'function' ? await call(window.__gpp, ['ping']) : null;
    out.tcf = typeof window.__tcfapi === 'function';
    const names = window._pbjsGlobals || (window.pbjs ? ['pbjs'] : []);
    out.prebid = names.map(n => {
      const p = window[n];
      if (!p || typeof p.getConfig !== 'function') return { name: n, loaded: false };
      const us = p.getConfig('userSync') || {};
      return {
        name: n, loaded: true, version: p.version,
        consentManagement: p.getConfig('consentManagement') || null,
        userSyncEnabled: us.syncEnabled !== false,
      };
    });
    out.gpt = !!(window.googletag && window.googletag.apiReady);
    out.gpc = navigator.globalPrivacyControl === true;
    return JSON.parse(JSON.stringify(out));
  });
}

// Plain language rows for the signals table
// ---------- what Amplitude and Google Analytics actually send ----------
// Records the kind of request, the event names, whether an ID was attached
// (yes/no only, never the value), and Google's consent flag (gcs).
function describeAnalytics(req, host) {
  const isAmp = matches(host, ['amplitude.com']);
  const isGA = matches(host, ['google-analytics.com', 'analytics.google.com']) ||
    (host.endsWith('googletagmanager.com') && /\/g\/collect/.test(req.url()));
  if (!isAmp && !isGA) return null;
  let u;
  try { u = new URL(req.url()); } catch (_) { return null; }
  const vendor = isAmp ? 'Amplitude' : 'Google Analytics';
  const endpoint = host + u.pathname;
  const type = req.resourceType();
  if (type === 'script' || /\.js$/.test(u.pathname)) {
    return { vendor, kind: 'script load', endpoint, events: [], ids: '', consent: '' };
  }
  let body = '';
  try { body = req.postData() || ''; } catch (_) {}
  const events = [];
  let ids = 'no';
  let consent = '';

  if (isAmp) {
    // HTTP API v2 is JSON {events:[...]}; the older endpoint posts e=[...]
    let list = [];
    const tryJson = s => { try { return JSON.parse(s); } catch (_) { return null; } };
    const j = tryJson(body);
    if (j && Array.isArray(j.events)) list = j.events;
    else if (Array.isArray(j)) list = j;
    else {
      const e = new URLSearchParams(body).get('e');
      const parsed = e && tryJson(e);
      if (Array.isArray(parsed)) list = parsed;
    }
    for (const ev of list) {
      if (ev && ev.event_type) events.push(ev.event_type);
      if (ev && (ev.device_id || ev.user_id)) ids = [ev.device_id ? 'device id' : '', ev.user_id ? 'user id' : ''].filter(Boolean).join(' + ');
    }
    if (!list.length) return { vendor, kind: body ? 'other call' : 'config / other call', endpoint, events: [], ids: '', consent: '' };
  } else {
    // GA4: one hit in the query string, or several hits as lines in the body
    const hits = [u.searchParams];
    for (const line of body.split('\n')) if (line.includes('en=')) hits.push(new URLSearchParams(line));
    for (const p of hits) {
      if (p.get('en')) events.push(p.get('en'));
    }
    if (u.searchParams.get('cid') || u.searchParams.get('_p')) ids = 'client id';
    consent = u.searchParams.get('gcs') || '';
  }
  return { vendor, kind: 'data sent', endpoint, events: [...new Set(events)], ids, consent };
}

// GA consent mode: G1xy, where x = ad storage and y = analytics storage (1 granted, 0 denied)
function gcsText(gcs) {
  const m = /^G1([01-])([01-])$/.exec(gcs || '');
  if (!m) return gcs || '-';
  const s = c => (c === '1' ? 'granted' : c === '0' ? 'denied' : 'not set');
  return `${gcs} (ads ${s(m[1])}, analytics ${s(m[2])})`;
}

// Group the analytics requests of one run into rows
function analyticsRows(run) {
  const rows = {};
  for (const a of run.analytics) {
    const k = `${a.vendor}|${a.kind}|${a.endpoint}`;
    const r = rows[k] = rows[k] || { vendor: a.vendor, kind: a.kind, endpoint: a.endpoint, count: 0, events: new Set(), ids: new Set(), consent: new Set() };
    r.count++;
    a.events.forEach(e => r.events.add(e));
    if (a.ids) r.ids.add(a.ids);
    if (a.consent) r.consent.add(a.consent);
  }
  return Object.values(rows).map(r => ({
    vendor: r.vendor, kind: r.kind, endpoint: r.endpoint, count: r.count,
    events: [...r.events].join(', ') || '-',
    ids: [...r.ids].join(', ') || '-',
    consent: [...r.consent].map(gcsText).join(', ') || '-',
  })).sort((a, b) => a.vendor.localeCompare(b.vendor) || a.kind.localeCompare(b.kind));
}

function signalRows(optIn, optOut) {
  const usp = s => {
    if (!s.usp) return 'not on page';
    const str = s.usp.data && s.usp.data.uspString;
    if (!str) return s.usp.timeout ? 'no answer' : 'no string';
    const flag = str[2];
    return `${str} (${flag === 'Y' ? 'says opted out' : flag === 'N' ? 'says NOT opted out' : 'not applicable'})`;
  };
  const gpp = s => {
    if (!s.gpp) return 'not on page';
    const d = s.gpp.data || {};
    if (s.gpp.timeout) return 'no answer';
    const str = d.gppString || '';
    const secs = (d.applicableSections || []).join(',');
    return str ? `${str.length > 40 ? str.slice(0, 40) + '…' : str} (sections ${secs || 'none'})` : `empty (sections ${secs || 'none'})`;
  };
  const prebid = s => {
    if (!s.prebid.length) return 'not found';
    return s.prebid.map(p => {
      if (!p.loaded) return `${p.name}: not loaded`;
      const cm = p.consentManagement;
      const cmText = cm ? 'consent module: ' + Object.keys(cm).filter(k => k !== 'cmpApi').join('/') : 'no consent module';
      return `${p.name} ${p.version || ''}, ${cmText}, user sync ${p.userSyncEnabled ? 'on' : 'off'}`;
    }).join('; ');
  };
  return [
    { signal: 'US Privacy string (__uspapi)', in: usp(optIn.signals), out: usp(optOut.signals), why: 'Older CCPA signal. Third character Y means opted out of sale.' },
    { signal: 'GPP (__gpp)', in: gpp(optIn.signals), out: gpp(optOut.signals), why: 'Current US privacy signal that Prebid and Google read.' },
    { signal: 'TCF (__tcfapi)', in: optIn.signals.tcf ? 'present' : 'not on page', out: optOut.signals.tcf ? 'present' : 'not on page', why: 'EU signal. Not expected for US visitors.' },
    { signal: 'Prebid', in: prebid(optIn.signals), out: prebid(optOut.signals), why: 'Header bidding. Needs a consent module to pass the opt out to bidders.' },
    { signal: 'Google Ad Manager (GPT)', in: optIn.signals.gpt ? 'loaded' : 'not found', out: optOut.signals.gpt ? 'loaded' : 'not found', why: 'Reads GPP or US Privacy if the page passes it.' },
  ];
}

// OneTrust saves the visitor's choice in the OptanonConsent cookie,
// as "groups=1xOT:1,2xOT:0,..." where 1 = on and 0 = off.
function readSavedConsent(rawCookies) {
  const oc = rawCookies.find(c => c.name === 'OptanonConsent');
  const closed = rawCookies.find(c => c.name === 'OptanonAlertBoxClosed');
  if (!oc) return { found: false, groups: {}, raw: '', bannerClosed: !!closed, geolocation: '' };
  let value = oc.value;
  try { value = decodeURIComponent(value); } catch (_) {}
  const m = value.match(/(?:^|&)groups=([^&]*)/);
  const g = value.match(/(?:^|&)geolocation=([^&]*)/);
  const geolocation = g ? g[1].replace(';', ', ') : '';
  const groups = {};
  if (m) {
    for (const part of m[1].split(',')) {
      const [id, state] = part.split(':');
      if (id) groups[id] = state === '1' ? 'on' : state === '0' ? 'off' : state;
    }
  }
  return { found: true, groups, raw: m ? m[1] : '', bannerClosed: !!closed, geolocation };
}

// Known OneTrust group names on ajc.com
const GROUP_NAMES = {
  '1xOT': 'Strictly Necessary',
  '2xOT': 'Performance',
  '3xOT': 'Functional',
  '4xOT': 'Targeting',
};

// ---------- everything else on the page ----------
// AJC's own sites and the consent tool itself; never flagged
const FIRST_PARTY = ['ajc.com', 'uatl.com', 'dawgnation.com', 'accessatlanta.com', 'arcpublishing.com', 'cookielaw.org', 'onetrust.com', 'localhost'];

// Known vendors, so the list below shows names instead of only hosts.
// Anything not listed here still shows up, under "Unlabeled".
const VENDORS = {
  'Ad serving': {
    'Google Ad Manager / AdSense': ['doubleclick.net', 'googlesyndication.com', 'googletagservices.com', 'adtrafficquality.google', '2mdn.net', 'imasdk.googleapis.com'],
    'Amazon ads': ['amazon-adsystem.com'],
    'FreeWheel': ['fwmrm.net'],
    'SpringServe': ['springserve.com'],
    'Nativo': ['ntv.io'],
  },
  'Header bidding / cookie sync': {
    'Magnite (Rubicon)': ['rubiconproject.com'],
    'OpenX': ['openx.net'],
    'PubMatic': ['pubmatic.com'],
    'Index Exchange': ['casalemedia.com', 'indexww.com'],
    'Xandr': ['adnxs.com'],
    'Criteo': ['criteo.com', 'criteo.net'],
    'The Trade Desk': ['adsrvr.org'],
    'TripleLift': ['3lift.com'],
    'Sovrn': ['lijit.com'],
    '33Across': ['33across.com', 'tynt.com'],
    'Sonobi': ['sonobi.com'],
    'GumGum': ['gumgum.com'],
    'Seedtag': ['seedtag.com'],
    'Sharethrough': ['sharethrough.com'],
    'Equativ (Smart AdServer)': ['smartadserver.com'],
    'Yahoo': ['analytics.yahoo.com', 'ads.yahoo.com'],
    'Adform': ['adform.net'],
    'BidSwitch': ['bidswitch.net'],
    'LiveIntent': ['liadm.com', 'liveintent.com'],
    'Media.net': ['media.net'],
    'Rakuten (rfihub)': ['rfihub.com'],
    'Basis (SiteScout)': ['sitescout.com'],
    'Epsilon (Dotomi)': ['dotomi.com'],
    'Improve Digital': ['360yield.com'],
    'RTB House': ['creativecdn.com'],
    'StackAdapt': ['stackadapt.com'],
    'Unruly': ['unrulymedia.com'],
    'OneTag': ['onetag-sys.com'],
    'Kueez': ['kueezrtb.com'],
    'Ogury (Presage)': ['presage.io'],
    'Smaato': ['smaato.net'],
    'Sparteo': ['sparteo.com'],
    'Rich Audience': ['richaudience.com'],
    'LoopMe': ['loopme.me'],
    'Beeswax (bidr)': ['bidr.io'],
    'RhythmOne (1rx)': ['1rx.io'],
    'Adelphic (ipredictive)': ['ipredictive.com'],
  },
  'Analytics / measurement': {
    'Google Analytics': ['google-analytics.com', 'analytics.google.com'],
    'Amplitude': ['amplitude.com'],
    'Marfeel': ['marfeel.com'],
    'Chartbeat': ['chartbeat.com', 'chartbeat.net'],
    'Comscore': ['scorecardresearch.com'],
    'Piano': ['piano.io', 'tinypass.com', 'cxense.com'],
  },
};

function vendorOf(host) {
  for (const [category, vendors] of Object.entries(VENDORS)) {
    for (const [name, list] of Object.entries(vendors)) {
      if (matches(host, list)) return { category, name };
    }
  }
  return null;
}

// Third party hosts called (and cookies set) when opted out, outside the gated GTM tags
function stillRunning(optOut) {
  const covered = [...Object.values(GATED), ...Object.values(KNOWN_UNGATED)].flat();
  const byVendor = {};
  const unlabeled = [];
  for (const host of [...optOut.hosts].sort()) {
    if (matches(host, FIRST_PARTY) || matches(host, covered)) continue;
    const v = vendorOf(host);
    if (!v) { unlabeled.push({ host, requests: optOut.counts[host] || 0 }); continue; }
    const k = `${v.category}|${v.name}`;
    byVendor[k] = byVendor[k] || { category: v.category, vendor: v.name, hosts: [], requests: 0, cookies: [] };
    byVendor[k].hosts.push(host);
    byVendor[k].requests += optOut.counts[host] || 0;
  }
  for (const c of optOut.cookies) {
    const v = vendorOf(c.domain);
    if (!v) continue;
    const k = `${v.category}|${v.name}`;
    if (byVendor[k]) byVendor[k].cookies.push(c.name);
  }
  const order = Object.keys(VENDORS);
  const vendors = Object.values(byVendor).sort((a, b) =>
    order.indexOf(a.category) - order.indexOf(b.category) || a.vendor.localeCompare(b.vendor));
  for (const v of vendors) v.loadedBy = topLoaders(optOut.loaders, v.hosts);
  for (const u of unlabeled) u.loadedBy = topLoaders(optOut.loaders, [u.host], 1);
  return { vendors, unlabeled };
}

// First party cookies that ad tags set on ajc.com itself, by cookie name
const AD_COOKIE_NAMES = {
  'Meta / Facebook': [/^_fbp$/, /^_fbc$/],
  'TikTok': [/^_ttp$/, /^ttcsid/, /^_tt_enable_cookie$/],
  'Reddit': [/^_rdt_uuid$/, /^_rdt_cid$/],
  'Twitter / X': [/^_twclid$/, /^twclid$/],
  'LinkedIn': [/^li_fat_id$/],
  'Google Ads': [/^_gcl_/],
};

// Which tag a cookie belongs to: by name first, then by the domain that set it
function cookieOwner(c) {
  for (const [name, pats] of Object.entries(AD_COOKIE_NAMES)) {
    if (pats.some(p => p.test(c.name))) return name;
  }
  for (const [name, list] of Object.entries({ ...GATED, ...KNOWN_UNGATED })) {
    if (matches(c.domain, list)) return name;
  }
  return null;
}

function cookieReport(optIn, optOut) {
  const key = c => `${c.name}|${c.domain}`;
  const inKeys = new Set(optIn.cookies.map(key));
  const outKeys = new Set(optOut.cookies.map(key));
  const preKeys = new Set((optOut.preChoice || []).map(key));
  const all = new Map();
  [...optIn.cookies, ...optOut.cookies, ...(optOut.preChoice || [])].forEach(c => all.set(key(c), c));
  const ad = [], other = [];
  for (const [k, c] of all) {
    const row = {
      cookie: c.name,
      domain: c.domain,
      tag: cookieOwner(c),
      'opted in': inKeys.has(k) ? 'set' : '-',
      'opted out': outKeys.has(k) ? 'set' : '-',
      'first page view': preKeys.has(k) ? 'set' : '-',
    };
    (row.tag ? ad : other).push(row);
  }
  const sort = (a, b) => (a.tag || '').localeCompare(b.tag || '') || a.domain.localeCompare(b.domain) || a.cookie.localeCompare(b.cookie);
  ad.sort(sort);
  other.sort(sort);
  return { ad, other };
}

function printRun(label, run) {
  console.log(`\n=== ${label} ===`);
  console.log(`OnetrustActiveGroups: ${run.activeGroups}`);
  console.log(`Targeting (4xOT) active: ${String(run.activeGroups).includes('4xOT') ? 'YES' : 'NO'}`);
  console.log(`OneTrust location: ${run.saved.geolocation || 'unknown'}`);
  console.log(run.saved.found
    ? `Saved in OptanonConsent cookie: ${run.saved.raw}`
    : 'OptanonConsent cookie: NOT FOUND');
}

// Table of what OneTrust saved for each group, opted in vs opted out
function savedConsentRows(optIn, optOut) {
  const ids = [...new Set([...Object.keys(optIn.saved.groups), ...Object.keys(optOut.saved.groups)])].sort();
  return ids.map(id => {
    const inState = optIn.saved.groups[id] || '-';
    const outState = optOut.saved.groups[id] || '-';
    let check;
    if (id === '1xOT') check = outState === 'on' ? '✅ on (always required)' : '⚠️ check';
    else check = outState === 'off' ? '✅ saved as off' : outState === '-' ? 'not in cookie' : '❌ still on';
    return { group: id, name: GROUP_NAMES[id] || '', 'opted in': inState, 'opted out': outState, check };
  });
}

(async () => {
  console.log(`Testing ${pageUrl()} (waiting ${WAIT_SECONDS}s per run)${GEO ? ', as a visitor from ' + GEO : ''}`);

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
    const loadedBy = firedOut ? topLoaders(optOut.loaders, outGated[name]) : '';
    rows.push({ tag: name, 'opted in': firedIn ? 'fired' : '-', 'opted out': firedOut ? 'fired' : '-', result, 'loaded by (opted out)': loadedBy });
    if (firedOut) console.log(`  ${name} hosts when opted out: ${outGated[name].join(', ')}  <- ${loadedBy}`);
  }
  console.table(rows);

  console.log('\n=== KNOWN UNGATED (info only, expected to still fire) ===');
  for (const [name, list] of Object.entries(outUngated)) {
    console.log(`  ${name}: ${list.length ? 'fired when opted out' : 'not seen'}`);
  }

  // cookies
  const cookies = cookieReport(optIn, optOut);
  const adCookiesLeft = cookies.ad.filter(r => r['opted out'] === 'set' && !Object.keys(KNOWN_UNGATED).includes(r.tag));
  console.log('\n=== AD COOKIES (should NOT be set when opted out) ===');
  console.table(cookies.ad);
  console.log(`\nOther cookies (ajc.com, OneTrust, analytics, ad stack outside GTM): ${cookies.other.length}. Full list in the results file.`);

  // everything else still running when opted out
  const extra = stillRunning(optOut);
  console.log('\n=== STILL RUNNING WHEN OPTED OUT (outside this GTM change) ===');
  console.table(extra.vendors.map(v => ({ category: v.category, vendor: v.vendor, requests: v.requests, cookies: v.cookies.length, 'loaded by': v.loadedBy })));
  console.log(`Unlabeled third party hosts: ${extra.unlabeled.length}. Full list in the results file.`);

  const sigRows = signalRows(optIn, optOut);
  const anIn = analyticsRows(optIn), anOut = analyticsRows(optOut);
  console.log('\n=== ANALYTICS DETAIL: OPTED IN ===');
  console.table(anIn);
  console.log('\n=== ANALYTICS DETAIL: OPTED OUT ===');
  console.table(anOut);

  console.log('\n=== SCRIPTS WRAPPING NETWORK CALLS (skipped when finding who loaded what) ===');
  console.log(optOut.wrappers.length ? optOut.wrappers.map(w => `  ${w.script}  (loaded by ${w.loadedBy})`).join('\n') : '  (none found)');

  console.log('\n=== PRIVACY SIGNALS THE AD STACK CAN READ ===');
  console.table(sigRows.map(r => ({ signal: r.signal, 'opted in': r.in, 'opted out': r.out })));

  // everything else that showed up opted in but went away opted out
  const dropped = [...optIn.hosts].filter(h => !optOut.hosts.has(h)).sort();
  console.log('\n=== Other hosts seen opted IN but NOT opted OUT ===');
  console.log(dropped.length ? '  ' + dropped.join('\n  ') : '  (none)');

  // save full host lists for reference
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const outFile = path.join(__dirname, `results-${stamp}.json`);
  fs.writeFileSync(outFile, JSON.stringify({
    url: pageUrl(),
    geo: GEO || null,
    oneTrustLocation: { optedIn: optIn.saved.geolocation, optedOut: optOut.saved.geolocation },
    waitSeconds: WAIT_SECONDS,
    optedIn: { activeGroups: optIn.activeGroups, hosts: [...optIn.hosts].sort() },
    optedOut: { activeGroups: optOut.activeGroups, hosts: [...optOut.hosts].sort() },
    results: rows,
    adCookies: cookies.ad,
    otherCookies: cookies.other,
    stillRunningWhenOptedOut: extra,
    privacySignals: { optedIn: optIn.signals, optedOut: optOut.signals },
    loadedByHostWhenOptedOut: optOut.loaders,
    wrapperScriptsWhenOptedOut: optOut.wrappers,
    analyticsDetail: { optedIn: anIn, optedOut: anOut },
  }, null, 2));

  console.log(`\nFull host lists saved to ${outFile}`);

  // One CSV with every section, for Excel
  const csvRows = [['Section', 'Name', 'Domain or host', 'Tag or vendor', 'Category', 'Opted in', 'Opted out', 'Requests when opted out', 'Result', 'Loaded by (opted out)']];
  for (const r of savedConsentRows(optIn, optOut)) {
    csvRows.push(['Saved consent', r.group, 'OptanonConsent cookie', r.name, 'OneTrust', r['opted in'], r['opted out'], '', r.check.replace(/^[^a-z]+/i, ''), '']);
  }
  for (const [label, list] of [['opted in', anIn], ['opted out', anOut]]) {
    for (const r of list) {
      csvRows.push(['Analytics detail', r.vendor, r.endpoint, r.vendor, r.kind,
        label === 'opted in' ? `${r.count} request(s)` : '', label === 'opted out' ? `${r.count} request(s)` : '', '',
        `events: ${r.events}; ids: ${r.ids}; consent: ${r.consent}`, '']);
    }
  }
  for (const r of sigRows) {
    csvRows.push(['Privacy signal', r.signal, '', '', 'Signal', r.in, r.out, '', r.why, '']);
  }
  for (const r of rows) {
    const hostsOut = outGated[r.tag].join(' ');
    csvRows.push(['Gated ad tag', r.tag, hostsOut || inGated[r.tag].join(' '), r.tag, 'GTM ad tag', r['opted in'], r['opted out'], '', r.result, r['loaded by (opted out)'] || '']);
  }
  for (const [name, list] of Object.entries(outUngated)) {
    csvRows.push(['Known ungated', name, list.join(' '), name, 'GTM tag (not gated yet)', '', list.length ? 'fired' : '-', '', 'info only']);
  }
  for (const r of cookies.ad) {
    const ungated = Object.keys(KNOWN_UNGATED).includes(r.tag);
    const res = r['opted out'] !== 'set' ? 'blocked' : ungated ? 'set (known ungated)' : 'set when opted out';
    csvRows.push(['Ad cookie', r.cookie, r.domain, r.tag, 'GTM ad tag', r['opted in'], r['opted out'], '', res + (r['first page view'] === 'set' ? ' (also set on first page view, before the choice)' : '')]);
  }
  for (const v of extra.vendors) {
    csvRows.push(['Still running when opted out', v.vendor, v.hosts.join(' '), v.vendor, v.category, '', 'called', v.requests, v.cookies.length ? 'cookies: ' + v.cookies.join(' ') : 'no cookies', v.loadedBy]);
  }
  for (const u of extra.unlabeled) {
    csvRows.push(['Unlabeled third party', u.host, u.host, '', 'Unlabeled', '', 'called', u.requests, '', u.loadedBy]);
  }
  for (const r of cookies.other) {
    csvRows.push(['Other cookie', r.cookie, r.domain, '', 'Other', r['opted in'], r['opted out'], '', '']);
  }
  const csvCell = v => {
    const s = String(v ?? '');
    return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  const csvFile = path.join(__dirname, `consent-report-${stamp}.csv`);
  // the BOM at the start makes Excel open it with the right characters
  fs.writeFileSync(csvFile, '﻿' + csvRows.map(r => r.map(csvCell).join(',')).join('\r\n') + '\r\n');
  console.log(`Spreadsheet saved to ${csvFile}`);

  // On GitHub Actions, also write a results table to the run's summary page
  if (process.env.GITHUB_STEP_SUMMARY) {
    const md = [
      `## OneTrust consent test`,
      `**Page:** ${URL_TO_TEST}  `,
      `**Watched for:** ${WAIT_SECONDS}s per run  `,
      `**Location:** ${GEO ? 'set to ' + GEO.toUpperCase() + ' for this test; ' : ''}OneTrust saw the visitor as ${optOut.saved.geolocation || optIn.saved.geolocation || 'unknown'}`,
      ``,
      `| | OnetrustActiveGroups | Targeting (4xOT) |`,
      `|---|---|---|`,
      `| Opted in | \`${optIn.activeGroups}\` | ${String(optIn.activeGroups).includes('4xOT') ? 'on' : 'off'} |`,
      `| Opted out | \`${optOut.activeGroups}\` | ${String(optOut.activeGroups).includes('4xOT') ? 'on' : 'off'} |`,
      ``,
      `### Saved consent (OptanonConsent cookie)`,
      optOut.saved.found
        ? `What OneTrust saved for each cookie category. Opted out should be off for everything except Strictly Necessary.`
        : `**❌ The OptanonConsent cookie was not found in the opted out run, so the choice may not have been saved.**`,
      ``,
      `| Group | Category | Opted in | Opted out | Check |`,
      `|---|---|---|---|---|`,
      ...savedConsentRows(optIn, optOut).map(r => `| ${r.group} | ${r.name} | ${r['opted in']} | ${r['opted out']} | ${r.check} |`),
      ``,
      `Banner marked as answered (OptanonAlertBoxClosed): opted in ${optIn.saved.bannerClosed ? 'yes' : 'no'}, opted out ${optOut.saved.bannerClosed ? 'yes' : 'no'}`,
      ``,
      `### Privacy signals the ad stack can read`,
      `How the opt out gets passed to ad tech. If these don't change when opted out, the ad stack has no way to know.`,
      ``,
      `| Signal | Opted in | Opted out | What it is |`,
      `|---|---|---|---|`,
      ...sigRows.map(r => `| ${r.signal} | ${r.in} | ${r.out} | ${r.why} |`),
      ``,
      `### Analytics detail`,
      `What Amplitude and Google Analytics actually sent in each run. "script load" only downloads the library. "data sent" carries events. "IDs attached" shows which kind of ID was included (or no), never the value. For Google, the consent flag shows whether ads and analytics storage were granted or denied.`,
      ``,
      `**Opted out**`,
      ``,
      `| Vendor | Kind | Endpoint | Requests | Events | IDs attached | Consent flag |`,
      `|---|---|---|---|---|---|---|`,
      ...(anOut.length ? anOut.map(r => `| ${r.vendor} | ${r.kind} | ${r.endpoint} | ${r.count} | ${r.events} | ${r.ids} | ${r.consent} |`) : ['| none | | | | | | |']),
      ``,
      `<details><summary>Opted in, for comparison</summary>`,
      ``,
      `| Vendor | Kind | Endpoint | Requests | Events | IDs attached | Consent flag |`,
      `|---|---|---|---|---|---|---|`,
      ...(anIn.length ? anIn.map(r => `| ${r.vendor} | ${r.kind} | ${r.endpoint} | ${r.count} | ${r.events} | ${r.ids} | ${r.consent} |`) : ['| none | | | | | | |']),
      ``,
      `</details>`,
      ``,
      `### Scripts wrapping network calls`,
      `These scripts sit in front of requests to many unrelated sites (usually error monitoring or an ad wrapper). The **Loaded by** columns skip past them to the script that really sent each request.`,
      ``,
      ...(optOut.wrappers.length
        ? optOut.wrappers.map(w => `* \`${w.script}\` (loaded by ${w.loadedBy})`)
        : ['* None found']),
      ``,
      `### Gated ad tags`,
      `| Tag | Opted in | Opted out | Result | Loaded by (opted out) |`,
      `|---|---|---|---|---|`,
      ...rows.map(r => `| ${r.tag} | ${r['opted in']} | ${r['opted out']} | ${r.result.startsWith('FAIL') ? '❌ ' : r.result === 'PASS' ? '✅ ' : ''}${r.result} | ${r['loaded by (opted out)'] || '-'} |`),
      ``,
      `### Known ungated (info only)`,
      ...Object.entries(outUngated).map(([n, l]) => `* ${n}: ${l.length ? 'fired when opted out' : 'not seen'}`),
      ``,
      failures ? `**${failures} gated tag group(s) fired when opted out.**` : `**No gated ad tags fired when opted out.**`,
      ``,
      `### Ad cookies`,
      `Cookies from the gated ad tags. "Opted out" only counts cookies set AFTER the visitor chose Reject All (the test clears everything except OneTrust's consent cookies after the choice). "First page view" shows what was already set on the visitor's first page, before any choice, since ajc.com is opt-out by default.`,
      ``,
      `| Cookie | Domain | Tag | First page view | Opted in | Opted out | Result |`,
      `|---|---|---|---|---|---|---|`,
      ...cookies.ad.map(r => {
        const ungated = Object.keys(KNOWN_UNGATED).includes(r.tag);
        const res = r['opted out'] !== 'set' ? '✅ blocked' : ungated ? 'set (known ungated)' : '❌ set when opted out';
        return `| \`${r.cookie}\` | ${r.domain} | ${r.tag} | ${r['first page view']} | ${r['opted in']} | ${r['opted out']} | ${res} |`;
      }),
      ``,
      (adCookiesLeft.length ? `**${adCookiesLeft.length} ad cookie(s) set after opting out.**` : `**No ad cookies set after opting out.**`) + ` ${cookies.ad.filter(r => r['first page view'] === 'set').length} ad cookie(s) were already set on the first page view, before the choice.`,
      ``,
      `<details><summary>All other cookies (${cookies.other.length}): ajc.com, OneTrust, analytics, ad stack outside GTM</summary>`,
      ``,
      `| Cookie | Domain | Opted in | Opted out |`,
      `|---|---|---|---|`,
      ...cookies.other.map(r => `| \`${r.cookie}\` | ${r.domain} | ${r['opted in']} | ${r['opted out']} |`),
      ``,
      `</details>`,
      ``,
      `### Still running when opted out (outside this GTM change)`,
      `Third party vendors that were still called after opting out of everything. These aren't part of the GTM change, and some may be allowed (for example, ads can still serve without personalization). This is a list to review, not a list of violations.`,
      ``,
      `**Loaded by** shows what brought each vendor onto the page: a script (like Google Tag Manager, Google Ad Manager, Prebid or AJC site code) or an iframe.`,
      ``,
      `| Category | Vendor | Requests | Cookies set | Loaded by |`,
      `|---|---|---|---|---|`,
      ...extra.vendors.map(v => `| ${v.category} | ${v.vendor} | ${v.requests} | ${v.cookies.length ? v.cookies.map(c => '`' + c + '`').join(', ') : '-'} | ${v.loadedBy} |`),
      ``,
      `<details><summary>Unlabeled third party hosts (${extra.unlabeled.length}): CDNs, fonts, video, and anything not in the vendor list</summary>`,
      ``,
      `| Host | Requests | Loaded by |`,
      `|---|---|---|`,
      ...extra.unlabeled.map(u => `| ${u.host} | ${u.requests} | ${u.loadedBy} |`),
      ``,
      `</details>`,
      ``,
      `**Download:** the spreadsheet (consent-report CSV, opens in Excel), full host lists and screenshots are in the run's Artifacts at the bottom of this page.`,
    ].join('\n');
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md + '\n');
  }
  console.log(failures ? `\n${failures} gated tag group(s) fired when opted out.` : '\nNo gated ad tags fired when opted out.');
  process.exit(failures || adCookiesLeft.length ? 1 : 0);
})().catch(err => {
  console.error('Test failed to run:', err.message);
  process.exit(2);
});
