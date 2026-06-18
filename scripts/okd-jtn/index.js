require('dotenv').config({ path: require('path').resolve(__dirname, '../../.env') });
const { chromium } = require('playwright');
const axios = require('axios');
const fs = require('fs');
const path = require('path');
const FormData = require('form-data');

// ─── Configuration ────────────────────────────────────────────────────────────
const CONFIG = {
  loginUrl: process.env.LOGIN_URL ||
    'https://oauth-openshift.apps.kpaasjtn1.telkom.co.id/oauth/authorize?client_id=console&redirect_uri=https%3A%2F%2Fconsole-kpaasjtn1.telkom.co.id%2Fauth%2Fcallback&response_type=code&scope=user%3Afull&state=91be8115',
  // Support multiple dashboard URLs via OKD_JTN_DASHBOARD_URLS (comma-separated)
  dashboardUrls: process.env.OKD_JTN_DASHBOARD_URLS
    ? process.env.OKD_JTN_DASHBOARD_URLS.split(',').map(u => u.trim()).filter(Boolean)
    : (process.env.OKD_JTN_DASHBOARD_URL || process.env.DASHBOARD_URL
        ? [process.env.OKD_JTN_DASHBOARD_URL || process.env.DASHBOARD_URL]
        : []),
  username: process.env.OKD_JTN_USERNAME || process.env.APPDYN_USERNAME,
  password: process.env.OKD_JTN_PASSWORD || process.env.APPDYN_PASSWORD,
  telegramToken: process.env.TELEGRAM_TOKEN,
  telegramChatId: (() => {
    const raw = process.env.TELEGRAM_CHAT_ID || '';
    return raw.includes('_') ? raw.split('_')[0] : raw;
  })(),
  telegramThreadId: (() => {
    const raw = process.env.TELEGRAM_CHAT_ID || '';
    return raw.includes('_') ? raw.split('_')[1] : null;
  })(),
  telegramTagUsers: process.env.TELEGRAM_TAG_USERS
    ? process.env.TELEGRAM_TAG_USERS.split(',').map(u => u.trim()).filter(Boolean)
    : [],
  sessionFile: path.resolve(__dirname, '../../sessions/okd-jtn-auth.json'),
  screenshotFile: path.resolve(__dirname, 'result.png'),
  headless: process.env.HEADLESS !== 'false',
  maxRetries: 3,
  timeout: 30000,
};

// ─── Session Helpers ──────────────────────────────────────────────────────────

function loadSession() {
  try {
    if (fs.existsSync(CONFIG.sessionFile)) {
      const session = JSON.parse(fs.readFileSync(CONFIG.sessionFile, 'utf-8'));
      console.log('[Session] Loaded existing session from auth.json');
      return session;
    }
  } catch (err) {
    console.warn('[Session] Failed to load auth.json:', err.message);
  }
  return null;
}

async function saveSession(context) {
  try {
    const state = await context.storageState();
    fs.writeFileSync(CONFIG.sessionFile, JSON.stringify(state, null, 2), 'utf-8');
    console.log('[Session] Session saved to auth.json');
  } catch (err) {
    console.warn('[Session] Failed to save session:', err.message);
  }
}

// ─── Login Check ──────────────────────────────────────────────────────────────

async function checkLogin(page) {
  console.log('[Auth] Checking session – waiting for dashboard element…');
  try {
    await page.waitForSelector('.co-resource-item__resource-name', {
      state: 'visible',
      timeout: 20000,
    });
    const currentUrl = page.url();
    const onDashboard = currentUrl.includes('console-kpaasjtn1.telkom.co.id');
    if (onDashboard) {
      console.log('[Auth] ✅ Session valid – element visible on dashboard.');
      return true;
    }
    console.log(`[Auth] ❌ Element found but on wrong domain: ${currentUrl}`);
    return false;
  } catch {
    console.log(`[Auth] ❌ Session invalid – element not found. URL: ${page.url()}`);
    return false;
  }
}

// ─── Login Flow ───────────────────────────────────────────────────────────────

async function doLogin(page) {
  const { username, password, dashboardUrls, timeout } = CONFIG;
  const dashboardUrl = dashboardUrls[0];

  if (!username || !password) {
    throw new Error('OKD_JTN_USERNAME or OKD_JTN_PASSWORD is not set.');
  }

  console.log(`[Login] Navigating to dashboard to trigger OAuth redirect…`);
  await page.goto(dashboardUrl, { waitUntil: 'networkidle', timeout });

  // ── Step 1: IDP Selection page → click "htpasswd-kawan" ──────────────────
  console.log('[Login] Waiting for IDP selection page…');
  await page.waitForSelector('a[title="Log in with htpasswd-kawan"]', {
    state: 'visible',
    timeout,
  });
  console.log('[Login] Clicking htpasswd-kawan…');
  await Promise.all([
    page.waitForNavigation({ waitUntil: 'networkidle', timeout }).catch(() => {}),
    page.click('a[title="Log in with htpasswd-kawan"]'),
  ]);

  // ── Step 2: Credentials form ──────────────────────────────────────────────
  console.log('[Login] Waiting for credentials form (#inputUsername)…');
  await page.waitForSelector('#inputUsername', { state: 'visible', timeout });

  await page.fill('#inputUsername', username);
  await page.fill('#inputPassword', password);
  console.log('[Login] Credentials filled.');

  // ── Step 3: Submit ────────────────────────────────────────────────────────
  console.log('[Login] Submitting form…');
  await Promise.all([
    page.waitForNavigation({ waitUntil: 'networkidle', timeout }).catch(() => {}),
    page.click('button[type="submit"]'),
  ]);

  // ── Step 4: Verify landed on dashboard ───────────────────────────────────
  console.log('[Login] Verifying login success…');
  const success = await checkLogin(page);

  if (!success) {
    const dbg = path.resolve(__dirname, 'error_debug.png');
    await page.screenshot({ path: dbg, fullPage: true }).catch(() => {});
    console.error(`[Login] ❌ Login failed. Debug screenshot: ${dbg}`);
  }
  return success;
}

// ─── Metrics Scraper ──────────────────────────────────────────────────────────

async function scrapeMetrics(page) {
  return await page.evaluate(() => {
    const t = (el) => (el ? el.innerText.trim().replace(/\s+/g, ' ') : null);

    const quotaName =
      t(document.querySelector('.co-resource-item__resource-name')) ||
      t(document.querySelector('h1')) || 'N/A';

    const rows = [];
    document.querySelectorAll('.co-m-table-grid__body .co-m-row').forEach((row) => {
      const resource = t(row.querySelector('.co-break-word'));
      const cols = row.querySelectorAll('.col-sm-3, .col-xs-3');
      const used = cols[0] ? t(cols[0]) : null;
      const max  = cols[1] ? t(cols[1]) : null;

      const iconEl = row.querySelector('.co-resource-quota-icon svg');
      let status = '🟢 OK';
      if (iconEl) {
        const cls = iconEl.getAttribute('class') || '';
        if (cls.includes('almost-full'))  status = '🔴 Almost Full';
        else if (cls.includes('almost-empty')) status = '🟡 Almost Empty';
      }

      if (resource) rows.push({ resource, used, max, status });
    });

    return { quotaName, rows };
  });
}

// ─── Caption Builder ──────────────────────────────────────────────────────────

function buildCaption(metrics) {
  const ts = new Date().toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' });
  const lines = [
    `☸️ *OKD_JTN ResourceQuota* - ${metrics.quotaName}`,
    `🕐 ${ts} WIB`,
    '',
    '📋 *Resource Usage*',
  ];

  if (metrics.rows && metrics.rows.length > 0) {
    metrics.rows.forEach(({ resource, used, max, status }) => {
      lines.push(`  ${status} \`${resource}\`: ${used || '-'} / ${max || '-'}`);
    });
  } else {
    lines.push('  (no data)');
  }

  return lines.join('\n');
}

// ─── Screenshot ───────────────────────────────────────────────────────────────

async function takeScreenshot(page, dashboardUrl) {
  const { screenshotFile, timeout } = CONFIG;
  // Generate unique screenshot filename from URL
  const urlSlug = dashboardUrl.split('/').pop() || 'dashboard';
  const shotFile = path.resolve(__dirname, `result_${urlSlug}.png`);

  console.log(`[Screenshot] Navigating to: ${dashboardUrl}`);
  await page.goto(dashboardUrl, { waitUntil: 'networkidle', timeout });

  await page.waitForSelector('.co-resource-item__resource-name', { state: 'visible', timeout })
    .catch(() => console.warn('[Screenshot] Element not found, proceeding anyway.'));

  await page.waitForTimeout(4000);

  const contentHeight = await page.evaluate(() => {
    const b = document.body, h = document.documentElement;
    return Math.max(b.scrollHeight, b.offsetHeight, h.clientHeight, h.scrollHeight, h.offsetHeight);
  });

  const viewportWidth = page.viewportSize().width;
  const clipHeight = Math.min(contentHeight, 1800);
  console.log(`[Screenshot] Clipping to ${clipHeight}px`);

  const metrics = await scrapeMetrics(page);
  console.log('[Screenshot] Metrics:', JSON.stringify(metrics, null, 2));

  await page.screenshot({ path: shotFile, clip: { x: 0, y: 0, width: viewportWidth, height: clipHeight } });
  console.log(`[Screenshot] Saved to ${shotFile}`);

  return { metrics, shotFile };
}

// ─── Telegram ─────────────────────────────────────────────────────────────────

async function sendTelegram(filePath, caption = 'OKD_JTN Dashboard') {
  const { telegramToken, telegramChatId, telegramThreadId } = CONFIG;
  if (!telegramToken || !telegramChatId) throw new Error('TELEGRAM_TOKEN or TELEGRAM_CHAT_ID missing.');

  const MAX_CAPTION = 1024;
  const safeCaption = caption.length > MAX_CAPTION ? caption.slice(0, MAX_CAPTION - 3) + '...' : caption;
  const url = `https://api.telegram.org/bot${telegramToken}/sendPhoto`;

  console.log('[Telegram] Sending…');
  try {
    const form = new FormData();
    form.append('chat_id', telegramChatId);
    if (telegramThreadId) form.append('message_thread_id', telegramThreadId);
    form.append('caption', safeCaption);
    form.append('parse_mode', 'Markdown');
    form.append('photo', fs.createReadStream(filePath));

    const res = await axios.post(url, form, { headers: form.getHeaders(), timeout: 30000 });
    if (res.data.ok) { console.log('[Telegram] ✅ Sent.'); return; }
    console.warn('[Telegram] Markdown failed – retrying plain text…');
  } catch (err) {
    console.warn(`[Telegram] Markdown request failed (${err.response?.status ?? err.message}), retrying plain text…`);
  }

  // Plain text fallback
  const formPlain = new FormData();
  formPlain.append('chat_id', telegramChatId);
  if (telegramThreadId) formPlain.append('message_thread_id', telegramThreadId);
  formPlain.append('caption', safeCaption);
  formPlain.append('photo', fs.createReadStream(filePath));

  const retry = await axios.post(url, formPlain, { headers: formPlain.getHeaders(), timeout: 30000 });
  if (retry.data.ok) { console.log('[Telegram] ✅ Sent (plain text).'); return; }
  throw new Error(`Telegram error: ${JSON.stringify(retry.data)}`);
}

async function sendTagUsersMessage() {
  const { telegramToken, telegramChatId, telegramThreadId, telegramTagUsers } = CONFIG;
  if (!telegramToken || !telegramChatId || telegramTagUsers.length === 0) return;

  const payload = {
    chat_id: telegramChatId,
    text: telegramTagUsers.join(' '),
  };
  if (telegramThreadId) payload.message_thread_id = telegramThreadId;

  await axios.post(`https://api.telegram.org/bot${telegramToken}/sendMessage`, payload, {
    timeout: 30000,
  });
}

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  console.log('='.repeat(60));
  console.log(' OKD_JTN Automation – starting…');
  console.log('='.repeat(60));

  const session = loadSession();
  const browser = await chromium.launch({ headless: CONFIG.headless });
  const context = await browser.newContext({
    ...(session ? { storageState: session } : {}),
    viewport: { width: 1440, height: 900 },
  });
  const page = await context.newPage();
  page.setDefaultTimeout(CONFIG.timeout);

  let loggedIn = false;

  try {
    if (session) {
      console.log('[Auth] Verifying stored session…');
      await page.goto(CONFIG.dashboardUrls[0], { waitUntil: 'networkidle', timeout: CONFIG.timeout });
      loggedIn = await checkLogin(page);
    }

    if (!loggedIn) {
      for (let attempt = 1; attempt <= CONFIG.maxRetries; attempt++) {
        console.log(`[Login] Attempt ${attempt} of ${CONFIG.maxRetries}…`);
        try {
          loggedIn = await doLogin(page);
          if (loggedIn) { await saveSession(context); break; }
        } catch (err) {
          console.error(`[Login] Attempt ${attempt} error: ${err.message}`);
          if (attempt === CONFIG.maxRetries) throw new Error(`All ${CONFIG.maxRetries} login attempts failed.`);
          await page.waitForTimeout(3000);
        }
      }
    }

    if (!loggedIn) throw new Error('Could not authenticate.');

    // Loop through all dashboard URLs
    for (const dashUrl of CONFIG.dashboardUrls) {
      console.log(`\n${'─'.repeat(60)}`);
      console.log(` Reporting: ${dashUrl.split('/').pop()}`);
      console.log(`${'─'.repeat(60)}`);

      try {
        const { metrics, shotFile } = await takeScreenshot(page, dashUrl);
        const caption = buildCaption(metrics);
        await sendTelegram(shotFile, caption);
      } catch (dashErr) {
        console.error(`[ERROR] Failed to report ${dashUrl}: ${dashErr.message}`);
      }
    }

    // Tag users once at the end
    await sendTagUsersMessage();

    console.log('='.repeat(60));
    console.log(' Done!');
    console.log('='.repeat(60));

  } catch (err) {
    console.error('[FATAL]', err.message);
    try {
      await page.screenshot({ path: path.resolve(__dirname, 'error_debug.png'), fullPage: true });
    } catch (_) {}
    process.exitCode = 1;
  } finally {
    await browser.close();
  }
}

main();
