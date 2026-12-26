const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');
const Site = require('../models/Site');
const puppeteer = require('puppeteer');
const dns = require('dns').promises;
const net = require('net');

const MAX_CONCURRENT_CHECKS = 3;
const MAX_QUEUE_SIZE = 20;
let activeChecks = 0;
const checkQueue = [];

// Headless Chrome ko har check ke baad zinda rakhne ke bajaye, jab koi check na
// ho (activeChecks==0 aur queue khali) to IDLE_MS baad band kar do — idle browser
// ka RAM free ho jaata hai. getBrowser() lazy hai, agla check use dobara launch
// kar leta hai, isliye behaviour same rehta hai, sirf idle RAM bachti hai.
const BROWSER_IDLE_MS = 60000;
let _idleTimer = null;

function runNextInQueue() {
  if (activeChecks >= MAX_CONCURRENT_CHECKS || checkQueue.length === 0) return;
  const { resolve, fn } = checkQueue.shift();
  activeChecks++;
  cancelBrowserIdle(); // check shuru ho raha hai — pending idle-close cancel karo
  fn().then(result => { resolve(result); }).catch(err => { resolve({ error: err }); }).finally(() => {
    activeChecks--;
    runNextInQueue();
    // Sab checks khatam aur queue khali → idle-close schedule karo.
    if (activeChecks === 0 && checkQueue.length === 0) scheduleBrowserIdle();
  });
}

function queuedCheck(fn) {
  return new Promise((resolve, reject) => {
    if (checkQueue.length >= MAX_QUEUE_SIZE) {
      return reject(new Error('Check queue busy hai, thodi der baad try karo'));
    }
    checkQueue.push({ resolve, fn });
    runNextInQueue();
  });
}

// ── SSRF guard ────────────────────────────────────────────────────────────
// checkUrl/host user-controlled hain aur seedhe Puppeteer se navigate hote hain.
// Sirf public http(s) hostnames allow karo — private/loopback/link-local IPs
// (internal network, cloud metadata endpoint waghera) block karo.
function isPrivateIP(ip) {
  if (net.isIPv4(ip)) {
    const p = ip.split('.').map(Number);
    if (p[0] === 10) return true;
    if (p[0] === 127) return true;
    if (p[0] === 0) return true;
    if (p[0] === 169 && p[1] === 254) return true;
    if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return true;
    if (p[0] === 192 && p[1] === 168) return true;
    return false;
  }
  if (net.isIPv6(ip)) {
    const lower = ip.toLowerCase();
    if (lower === '::1' || lower === '::') return true;
    if (lower.startsWith('fe80')) return true;
    if (/^fc|^fd/.test(lower)) return true;
    if (lower.startsWith('::ffff:')) {
      const v4 = lower.split(':').pop();
      if (net.isIPv4(v4)) return isPrivateIP(v4);
    }
    return false;
  }
  return true; // pehchana na jaaye to safe side pe block
}

async function isSafeCheckUrl(urlString) {
  let parsed;
  try {
    parsed = new URL(urlString);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (parsed.hostname === 'localhost') return false;

  let addresses;
  try {
    addresses = await dns.lookup(parsed.hostname, { all: true });
  } catch {
    return false;
  }
  if (!addresses.length) return false;
  return addresses.every(a => !isPrivateIP(a.address));
}

let _browser = null;

async function getBrowser() {
  if (_browser && _browser.connected) return _browser;
  _browser = await puppeteer.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu',
           '--blink-settings=imagesEnabled=false', '--disable-extensions', '--disable-sync']
  });
  _browser.on('disconnected', () => { _browser = null; });
  return _browser;
}

// ── Idle browser cleanup ────────────────────────────────────────────────────
// Koi check na chal raha ho to idle headless Chrome band karke RAM wapas do.
function cancelBrowserIdle() {
  if (_idleTimer) { clearTimeout(_idleTimer); _idleTimer = null; }
}

function scheduleBrowserIdle() {
  cancelBrowserIdle();
  _idleTimer = setTimeout(() => {
    _idleTimer = null;
    // Double-check: timer fire hone tak koi naya check aa gaya ho to band mat karo.
    if (activeChecks === 0 && checkQueue.length === 0 && _browser) {
      const b = _browser;
      _browser = null;            // agla check getBrowser() se fresh launch karega
      b.close().catch(() => {});  // idle Chrome band → RAM free
    }
  }, BROWSER_IDLE_MS);
  if (_idleTimer.unref) _idleTimer.unref(); // idle timer process ko zinda na rakhe
}

// Puppeteer ka default UA mein "HeadlessChrome" hota hai — kaafi WAFs/CDNs
// (jaise Fastly) isse detect karke block/redirect kar dete hain. Real desktop
// Chrome UA se navigate karna un false blocks ko avoid karta hai.
const DESKTOP_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36';

const RATE_LIMIT_STATUSES = new Set([429, 403]);
const MAX_CHECK_ATTEMPTS = 2;

async function checkScriptInNetwork(pageUrl, scriptName) {
  const browser = await getBrowser();
  const needle = scriptName.toLowerCase();

  for (let attempt = 1; attempt <= MAX_CHECK_ATTEMPTS; attempt++) {
    const page = await browser.newPage();
    await page.setUserAgent(DESKTOP_UA);
    let found = false;
    let navError = null;
    let mainResponse = null;
    const tagErrors = [];

    let earlyResolve;
    const earlyExit = new Promise(r => { earlyResolve = r; });

    // Humein sirf JS network activity mein interest hai (script mili ya nahi) —
    // visual rendering ki zaroorat nahi. CSS/fonts/media block karne se page
    // kaafi tez "idle" ho jaata hai, isliye check bhi tez complete hota hai.
    const BLOCKED_TYPES = new Set(['image', 'stylesheet', 'font', 'media']);
    await page.setRequestInterception(true);
    page.on('request', request => {
      if (request.url().toLowerCase().includes(needle)) {
        found = true;
        earlyResolve();
      }
      if (BLOCKED_TYPES.has(request.resourceType())) {
        request.abort().catch(() => {});
      } else {
        request.continue().catch(() => {});
      }
    });

    // Tag ka apna script jab console.error ya uncaught exception de, sirf wahi
    // pakdo (location/stack mein scriptName match karke) — poore page ki har
    // error nahi, warna kisi aur third-party script ka noise bhi "tag error"
    // dikhne lagega.
    page.on('console', msg => {
      if (msg.type() !== 'error') return;
      const loc = msg.location() || {};
      if ((loc.url || '').toLowerCase().includes(needle)) {
        tagErrors.push(msg.text());
      }
    });
    page.on('pageerror', err => {
      const stack = (err.stack || err.message || '').toLowerCase();
      if (stack.includes(needle)) {
        tagErrors.push(err.message);
      }
    });

    try {
      await Promise.race([
        page.goto(pageUrl, { waitUntil: 'networkidle2', timeout: 30000 })
          .then(resp => { mainResponse = resp; })
          .catch(err => { navError = err; }),
        earlyExit
      ]);
      // Agar script pehle hi request mein mil chuki hai to nav error ignore karo
      // (page baad mein slow/timeout ho sakta hai, par jo dhoondhna tha wo mil gaya).
      // Warna nav error ko "not found" mat treat karo — page hi load nahi hui to
      // pata nahi chalta script hai ya nahi, isliye error surface karna zaroori hai.
      if (!found && navError) throw navError;

      if (found) {
        // Early exit ke case mein script abhi-abhi request hui hai, execute/error
        // hone ka mauka nahi mila — thoda ruk ke dekho.
        await new Promise(r => setTimeout(r, 800));
        return { found: true, tagErrors: tagErrors.slice(0, 5), rateLimited: false };
      }

      // CDN/WAF (Cloudflare waghera) kabhi-kabhi hamari IP se aane wali request
      // ko 429/403 de deta hai (rate-limit/bot-block) — is case mein page pe
      // asli content kabhi load hi nahi hua, isliye "not found" bolna galat hai.
      // Thoda ruk ke ek baar retry karo (naya page/request, fresh chance).
      const rateLimited = !!(mainResponse && RATE_LIMIT_STATUSES.has(mainResponse.status()));
      if (rateLimited && attempt < MAX_CHECK_ATTEMPTS) {
        await page.close().catch(() => {});
        const retryAfterSec = parseInt((mainResponse.headers() || {})['retry-after'], 10);
        const waitMs = Number.isFinite(retryAfterSec) ? Math.min(retryAfterSec * 1000, 15000) : 5000;
        await new Promise(r => setTimeout(r, waitMs));
        continue;
      }

      if (!rateLimited) {
        // Bahut si tracking scripts jaan-boojhkar delay se (setTimeout/scroll/
        // requestIdleCallback) load hoti hain taaki page-speed score na bigde —
        // "networkidle2" us delay se PEHLE hi resolve ho jaata hai, isliye turant
        // "not found" bolna false-negative deta hai. Thoda aur grace time do.
        await Promise.race([earlyExit, new Promise(r => setTimeout(r, 4000))]);
      }
      return { found: false, tagErrors: tagErrors.slice(0, 5), rateLimited };
    } finally {
      await page.close().catch(() => {});
    }
  }
}

// Kaafi tags (xcel.js, trace.js, tracks.js, hybrid.js, xcite...) sirf checkout
// funnel pe load hote hain — login/cart ke peeche. Headless checker anonymous
// jata hai to site use login page pe bhej deti hai jahan tag hota hi nahi,
// isliye "not found" false-negative aata hai. Agar us site ke recent clicks aa
// rahe hain to tag pakka live hai — chahe bot use na dekh paye.
//
// Window 6 GHANTE rakha hai (din nahi): click_logs par kuch backends har row par
// 6h ka expireAt lagate hain (TTL se auto-delete), to us se purana data exist hi
// nahi karta. 6h se bada window jhootha "7 din" dikhata — jitna data zinda reh
// sakta hai utna hi window honest hai. Trafficked live tag 6h mein click deta hi hai.
const RECENT_CLICK_WINDOW_HOURS = 6;

async function recentClickCount(host) {
  const db = mongoose.connection.db;
  if (!db) return 0;
  // host "www.watsons.com.hk" ↔ origin "watsons.com.hk" dono taraf se match karo.
  const bare = host.toLowerCase().replace(/^www\./, '');
  const origins = [host.toLowerCase(), bare, 'www.' + bare];
  const since = new Date(Date.now() - RECENT_CLICK_WINDOW_HOURS * 60 * 60 * 1000);

  const clickLogs = db.collection('click_logs');
  const trackingData = db.collection('tracking_data');
  const [cl, td] = await Promise.all([
    clickLogs.countDocuments({ origin: { $in: origins }, timestamp: { $gte: since } }).catch(() => 0),
    // tracking_data.timestamp ISO string ho sakta hai — $toDate se safe compare.
    trackingData.countDocuments({
      origin: { $in: origins },
      $expr: { $gte: [{ $toDate: '$timestamp' }, since] },
    }).catch(() => 0),
  ]);
  return cl + td;
}

const HOSTNAME_RE = /^(?=.{1,253}$)(?!-)[a-z0-9-]{1,63}(?<!-)(\.(?!-)[a-z0-9-]{1,63}(?<!-))*\.[a-z]{2,}$/i;

function serverError(res, label, err) {
  console.error(label, err);
  res.status(500).json({ success: false, message: 'Kuch galat ho gaya, server logs check karo' });
}

// GET all sites
router.get('/', async (req, res) => {
  try {
    const sites = await Site.find().sort({ createdAt: -1 });
    res.json({ success: true, data: sites });
  } catch (err) {
    serverError(res, 'GET /api/sites failed:', err);
  }
});

// GET single site by host
router.get('/:host', async (req, res) => {
  try {
    const site = await Site.findOne({ host: req.params.host.toLowerCase() });
    if (!site) return res.status(404).json({ success: false, message: 'Site nahi mili' });
    res.json({ success: true, data: site });
  } catch (err) {
    serverError(res, 'GET /api/sites/:host failed:', err);
  }
});

// POST create or update site (upsert)
router.post('/', async (req, res) => {
  try {
    const { host, always, cartExtra, script, scriptUrl, api, pixel, checkString, checkUrl } = req.body;

    if (!host) {
      return res.status(400).json({ success: false, message: 'Host required hai' });
    }

    const cleanHost = String(host).replace(/^https?:\/\//, '').split('/')[0].toLowerCase();

    if (!HOSTNAME_RE.test(cleanHost)) {
      return res.status(400).json({ success: false, message: 'Host invalid hai — valid domain daalo (e.g. www.example.com)' });
    }

    for (const [label, val] of [['Script URL', scriptUrl], ['Check URL', checkUrl], ['API Endpoint', api], ['Pixel URL', pixel]]) {
      if (val) {
        try {
          const u = new URL(val);
          if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error();
        } catch {
          return res.status(400).json({ success: false, message: `${label} invalid hai — http(s):// se start honi chahiye` });
        }
      }
    }

    const site = await Site.findOneAndUpdate(
      { host: cleanHost },
      {
        $set: { always, cartExtra, script, scriptUrl, api, pixel, checkString, checkUrl },
        $setOnInsert: { host: cleanHost, campaign: cleanHost }
      },
      { upsert: true, new: true, runValidators: true }
    );

    res.json({ success: true, data: site, message: 'Site save ho gayi' });
  } catch (err) {
    serverError(res, 'POST /api/sites failed:', err);
  }
});

// GET check if script is live on site (network tab check via headless browser)
router.get('/:host/check', async (req, res) => {
  try {
    const site = await Site.findOne({ host: req.params.host.toLowerCase() });
    if (!site) return res.status(404).json({ success: false, message: 'Site nahi mili' });

    const checkStr = site.checkString || site.script;
    if (!checkStr) {
      return res.json({ success: true, found: null, reason: 'no-script' });
    }

    const pageUrl = site.checkUrl || (site.always ? `https://${site.host}` : `https://${site.host}/cart`);

    if (!(await isSafeCheckUrl(pageUrl))) {
      return res.status(400).json({ success: false, message: 'Check URL allowed nahi hai (internal/private address block hai)' });
    }

    let result;
    try {
      result = await queuedCheck(() => checkScriptInNetwork(pageUrl, checkStr));
    } catch (queueErr) {
      return res.status(503).json({ success: false, message: queueErr.message });
    }
    if (result && result.error) {
      const navErr = result.error;
      const isTimeout = navErr.name === 'TimeoutError' || /timeout/i.test(navErr.message || '');
      const msg = isTimeout
        ? 'Page load nahi hui (30s timeout) — site slow hai ya bot-protection block kar rahi hai. Manually browser mein check karo.'
        : 'Page load nahi ho payi — URL/site down ho sakti hai.';
      console.error('GET /api/sites/:host/check nav failed:', navErr);
      return res.status(502).json({ success: false, message: msg });
    }
    // Headless ne tag nahi dekha (aur rate-limit bhi nahi) — tab click data se
    // confirm karo. Recent clicks = tag live hai, bas checkout-gated hone ki wajah
    // se bot use nahi dekh paaya.
    let recentClicks = 0;
    if (!result.found && !result.rateLimited) {
      recentClicks = await recentClickCount(req.params.host.toLowerCase()).catch(() => 0);
    }

    res.json({
      success: true,
      found: result.found,
      rateLimited: !!result.rateLimited,
      recentClicks,
      recentWindowHours: RECENT_CLICK_WINDOW_HOURS,
      hasErrors: result.tagErrors.length > 0,
      errors: result.tagErrors,
      checked: checkStr,
      page: pageUrl
    });
  } catch (err) {
    serverError(res, 'GET /api/sites/:host/check failed:', err);
  }
});

// DELETE site
router.delete('/:host', async (req, res) => {
  try {
    const result = await Site.findOneAndDelete({ host: req.params.host.toLowerCase() });
    if (!result) return res.status(404).json({ success: false, message: 'Site nahi mili' });
    res.json({ success: true, message: 'Site delete ho gayi' });
  } catch (err) {
    serverError(res, 'DELETE /api/sites/:host failed:', err);
  }
});

router.closeBrowser = async function closeBrowser() {
  if (_browser) {
    await _browser.close();
    _browser = null;
  }
};

module.exports = router;
