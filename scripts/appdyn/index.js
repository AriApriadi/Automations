require('dotenv').config({ path: require('path').resolve(__dirname, '../../.env') });
const { chromium } = require('playwright');
const axios = require('axios');
const fs = require('fs');
const path = require('path');
const FormData = require('form-data');

// ─── Configuration ────────────────────────────────────────────────────────────
const BASE_URL = process.env.APPDYN_BASE_URL || 'https://appdyn.telkom.co.id/controller';
const TIME_RANGE = process.env.TIME_RANGE || 'last_12_hours.BEFORE_NOW.-1.-1.720';

const CONFIG = {
  loginUrl: process.env.LOGIN_URL || `${BASE_URL}/#/localLogin=true`,
  // List of dashboards to report – built dynamically from env vars
  dashboards: (() => {
    const list = [];
    // App dashboards from APPDYN_APPS (format: "name:id,name:id,...")
    if (process.env.APPDYN_APPS) {
      process.env.APPDYN_APPS.split(',').map(s => s.trim()).filter(Boolean).forEach(entry => {
        const [name, id] = entry.split(':').map(s => s.trim());
        if (name && id) {
          list.push({
            name,
            url: `${BASE_URL}/#/location=APP_DASHBOARD&timeRange=${TIME_RANGE}&application=${id}&dashboardMode=force`,
            screenshotFile: path.resolve(__dirname, `result_app_${id}.png`),
          });
        }
      });
    }
    // DB dashboards from APPDYN_DBS (format: "name:id:type,..." where type = server|config)
    if (process.env.APPDYN_DBS) {
      process.env.APPDYN_DBS.split(',').map(s => s.trim()).filter(Boolean).forEach(entry => {
        const parts = entry.split(':').map(s => s.trim());
        const name = parts[0];
        const id = parts[1];
        const idType = parts[2] || 'server'; // default to dbServerId
        const param = idType === 'config' ? 'dbConfigId' : 'dbServerId';
        if (name && id) {
          list.push({
            name,
            url: `${BASE_URL}/#/location=DB_MONITORING_SERVER_DASHBOARD&timeRange=${TIME_RANGE}&${param}=${id}`,
            screenshotFile: path.resolve(__dirname, `result_db_${id}.png`),
            type: 'db',
          });
        }
      });
    }
    return list;
  })(),
  // Keep legacy screenshotFile pointing to first dashboard for backward compat
  screenshotFile: path.resolve(__dirname, 'result_352.png'),
  username: process.env.APPDYN_USERNAME,
  password: process.env.APPDYN_PASSWORD,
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
  sessionFile: path.resolve(__dirname, '../../sessions/appdyn-auth.json'),
  headless: process.env.HEADLESS !== 'false',
  maxRetries: 3,
  timeout: 30000,
};

// ─── Session Helpers ──────────────────────────────────────────────────────────

/**
 * Load storageState from auth.json if it exists.
 * @returns {object|null} storageState object or null
 */
function loadSession() {
  try {
    if (fs.existsSync(CONFIG.sessionFile)) {
      const raw = fs.readFileSync(CONFIG.sessionFile, 'utf-8');
      const session = JSON.parse(raw);
      console.log('[Session] Loaded existing session from auth.json');
      return session;
    }
  } catch (err) {
    console.warn('[Session] Failed to load auth.json:', err.message);
  }
  return null;
}

/**
 * Save the current browser storageState to auth.json.
 * @param {import('playwright').BrowserContext} context
 */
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

/**
 * Check whether the session is still valid.
 *
 * After navigating to the dashboard URL, AppDynamics will:
 *   - Render `.adsDashboardRightSidePanelTabs`  →  session VALID  ✅
 *   - Redirect to login page                    →  session INVALID ❌
 *
 * We ONLY rely on the presence of that element. No URL string checks.
 *
 * @param {import('playwright').Page} page  (already navigated to dashboardUrl)
 * @returns {boolean}
 */
async function checkLogin(page) {
  console.log('[Auth] Checking session – waiting for dashboard panel element…');
  try {
    await page.waitForSelector('.adsDashboardRightSidePanelTabs', {
      state: 'attached',
      timeout: 20000,
    });
    console.log('[Auth] ✅ Session valid – .adsDashboardRightSidePanelTabs found.');
    return true;
  } catch {
    console.log(`[Auth] ❌ Session invalid – element not found. Current URL: ${page.url()}`);
    console.log('[Auth] Redirecting to login page…');
    await page.goto(CONFIG.loginUrl, { waitUntil: 'networkidle', timeout: CONFIG.timeout }).catch(() => {});
    return false;
  }
}


// ─── Login Flow ───────────────────────────────────────────────────────────────

/**
 * Perform the two-step login (username → Next → password → Log In).
 * @param {import('playwright').Page} page
 * @returns {boolean} true if login succeeded
 */
async function doLogin(page) {
  const { username, password, loginUrl, timeout } = CONFIG;

  if (!username || !password) {
    throw new Error('APPDYN_USERNAME or APPDYN_PASSWORD is not set in environment variables.');
  }

  console.log(`[Login] Navigating to login page: ${loginUrl}`);
  await page.goto(loginUrl, { waitUntil: 'networkidle', timeout });

  // ── Step 0: Handle SAML / SSO page → switch to local login ─────────────────
  // The DOM always has #userNameInput but it's hidden (ng-hide / display:none) when
  // SAML mode is active. We must click "Use Local Login" (#forcelogin) first to make
  // Angular toggle forceLocalLogin=true, which unhides the local login fields.

  for (let fix = 1; fix <= 4; fix++) {
    // Check real CSS visibility – isVisible() returns false for display:none elements
    const usernameActuallyVisible = await page.locator('#userNameInput').isVisible().catch(() => false);

    if (usernameActuallyVisible) {
      console.log('[Login] ✅ #userNameInput is visible – ready to fill.');
      break;
    }

    if (fix === 4) {
      throw new Error('[Login] Could not reach local login page (#userNameInput not visible after 3 attempts).');
    }

    console.log(`[Login] #userNameInput hidden/missing (attempt ${fix}) – checking for SAML mode…`);
    await page.screenshot({ path: require('path').resolve(__dirname, `error_debug_login_step0_${fix}.png`) }).catch(() => {});

    // SAML mode: #submitInput1 ("Log in with Single Sign-On") is visible
    const samlButtonVisible = await page.locator('#submitInput1').isVisible().catch(() => false);
    const forceLoginVisible  = await page.locator('#forcelogin').isVisible().catch(() => false);

    if (samlButtonVisible || forceLoginVisible) {
      // Click "Use Local Login" to switch Angular into local login mode
      const forceLoginLink =
        await page.$('#forcelogin') ||
        await page.$('a[id="forcelogin"]') ||
        await page.locator('a', { hasText: 'Use Local Login' }).first().elementHandle().catch(() => null);

      if (forceLoginLink) {
        console.log('[Login] SAML mode detected – clicking "Use Local Login"…');
        await forceLoginLink.click();
        // Wait for Angular to re-render the local login form
        await page.waitForFunction(
          () => {
            const el = document.querySelector('#userNameInput');
            if (!el) return false;
            const style = window.getComputedStyle(el);
            return style.display !== 'none' && style.visibility !== 'hidden';
          },
          { timeout: 8000 }
        ).catch(() => console.warn('[Login] Timed out waiting for #userNameInput to become visible after click.'));
      } else {
        console.log('[Login] SAML mode but #forcelogin not found – reloading loginUrl…');
        await page.goto(loginUrl, { waitUntil: 'networkidle', timeout });
        await page.waitForTimeout(1500);
      }
    } else {
      // Not on login page at all – navigate directly
      console.log('[Login] Not on login page – navigating to loginUrl…');
      await page.goto(loginUrl, { waitUntil: 'networkidle', timeout });
      await page.waitForTimeout(1500);
    }
  }

  console.log('[Login] Filling username…');
  const usernameInput = await page.waitForSelector('#userNameInput', { state: 'visible', timeout });
  await usernameInput.click({ clickCount: 3 }); // select all first
  await usernameInput.fill(username);

  // Click "Next" – wait for it to become enabled before clicking
  const nextButton = await page.waitForSelector('#submitInput', { state: 'visible', timeout });
  await nextButton.click();
  console.log('[Login] Clicked Next.');

  // ── Step 2: Enter password ────────────────────────────────────────────────
  console.log('[Login] Waiting for password field…');
  const passwordInput = await page.waitForSelector('#passwordInput', {
    state: 'visible',
    timeout,
  });
  // Pause for Angular to finish field transition animation
  await page.waitForTimeout(800);
  await passwordInput.click();

  // Use fill() for exact value (avoids special-char mistyping with type()),
  // then fire Angular-compatible events so ng-model updates isLoginDisabled.
  await passwordInput.fill(password);
  await page.evaluate(() => {
    const el = document.querySelector('#passwordInput');
    if (!el) return;
    ['input', 'change', 'keyup', 'blur'].forEach((eventName) => {
      el.dispatchEvent(new Event(eventName, { bubbles: true }));
    });
  });
  console.log('[Login] Password filled and Angular events dispatched.');

  // Wait until AngularJS removes the disabled attribute from the submit button
  console.log('[Login] Waiting for submit button to become enabled…');
  await page.waitForFunction(
    () => {
      const btn = document.querySelector('#submitInput');
      return btn && !btn.disabled && !btn.hasAttribute('disabled');
    },
    { timeout: 10000 }
  ).catch(() => {
    console.warn('[Login] Submit button did not become enabled within 10s – clicking anyway.');
  });
  console.log('[Login] Submit button ready.');

  const loginButton = await page.waitForSelector('#submitInput', { state: 'visible', timeout });
  await loginButton.click();
  console.log('[Login] Clicked Log In.');

  // ── Verify login success ──────────────────────────────────────────────────
  // AppDynamics redirects to HOME_FREQUENTLY_VISITED first after login,
  // so just wait until the URL leaves the login page entirely.
  console.log('[Login] Waiting for post-login redirect…');
  try {
    await page.waitForURL(
      (url) => {
        const u = url.toString();
        return (
          !u.includes('localLogin=true') &&
          !u.includes('/login') &&
          u.includes('/controller/')
        );
      },
      { timeout }
    );

    const landingUrl = page.url();
    console.log(`[Login] Login successful – landed on: ${landingUrl}`);
    return true;
  } catch {
    // Take a diagnostic screenshot to see what's on screen
    const debugShot = path.resolve(__dirname, 'error_debug.png');
    await page.screenshot({ path: debugShot, fullPage: true }).catch(() => {});
    console.error(`[Login] Redirect timed out. Debug screenshot: ${debugShot}`);

    const currentUrl = page.url();
    console.error(`[Login] Current URL: ${currentUrl}`);

    const hasUsernameField = (await page.$('#userNameInput')) !== null;
    const hasPasswordField = (await page.$('#passwordInput')) !== null;
    console.error(`[Login] Username field present: ${hasUsernameField}, Password field present: ${hasPasswordField}`);

    if (hasUsernameField || currentUrl.includes('localLogin=true') || currentUrl.includes('/login')) {
      console.error('[Login] Login failed – still on login page.');
      return false;
    }

    console.warn(`[Login] Unexpected URL but not login page – treating as success: ${currentUrl}`);
    return true;
  }
}

// ─── Metrics Scraper ──────────────────────────────────────────────────────────

/**
 * Scrape key metrics from the AppDynamics dashboard right panel.
 * Selectors are derived directly from the actual DOM structure.
 * @param {import('playwright').Page} page
 * @returns {object} metrics object
 */
async function scrapeMetrics(page) {
  return await page.evaluate(() => {
    const t = (el) => (el ? el.innerText.trim().replace(/\s+/g, ' ') : null);

    // ── App Name ─────────────────────────────────────────────────────────────
    // "SCONE-PRODUCTION" is in the main header/breadcrumb area
    const appName =
      t(document.querySelector('.adsBreadCrumbTitle')) ||
      t(document.querySelector('[class*="breadCrumb"] [class*="title"]')) ||
      t(document.querySelector('.ads-application-name')) ||
      document.title.split('|')[0].trim() ||
      'N/A';

    // ── Business Transaction Health ───────────────────────────────────────────
    // Located inside #ads-popover-step-bt-errors
    // <p class="ng-binding">0 critical, 0 warning, 200 normal</p>
    const btHealth = t(
      document.querySelector('#ads-popover-step-bt-errors .ads-health-bar-component-summary p')
    );

    // ── Node Health ───────────────────────────────────────────────────────────
    // Same class .ads-health-bar-component-summary p but second occurrence (outside BT section)
    const healthSummaries = [
      ...document.querySelectorAll('.ads-health-bar-component-summary p.ng-binding'),
    ];
    const nodeHealth = healthSummaries.length >= 2 ? t(healthSummaries[1]) : null;

    // ── Transaction Scorecard ─────────────────────────────────────────────────
    // Two scorecard containers exist; pick the visible one (aria-hidden="false" on parent)
    const allScorecards = [...document.querySelectorAll('.adsTransactionScorecardContainer')];
    const visibleScorecard =
      allScorecards.find((c) => {
        const wrapper = c.closest('[aria-hidden]');
        return !wrapper || wrapper.getAttribute('aria-hidden') === 'false';
      }) || allScorecards[0];

    const scorecardRows = [];
    if (visibleScorecard) {
      visibleScorecard.querySelectorAll('.adsTransactionScorecardRow').forEach((row) => {
        const label = t(row.querySelector('.adsTransactionScorecardLabelCol'));
        const pct   = t(row.querySelector('.adsTransactionScorecardPercentCol'));
        const count = t(row.querySelector('.adsTransactionScorecardNumberCol'));
        if (label && pct) {
          scorecardRows.push(`${label}: ${pct} (${count || '-'})`);
        }
      });
    }

    // ── Exceptions / HTTP Error Codes / Error Page Redirects ──────────────────
    // .adsExceptionCountsRow > .adsExceptionCountsNameCol + CountCol + RateCol
    const exceptions = [];
    document.querySelectorAll('.adsExceptionCountsRow').forEach((row) => {
      const name  = t(row.querySelector('.adsExceptionCountsNameCol'));
      const count = t(row.querySelector('.adsExceptionCountsCountCol'));
      const rate  = t(row.querySelector('.adsExceptionCountsRateCol'));
      if (name) {
        exceptions.push(`${name}: ${count || '-'} @ ${rate || '-'}`);
      }
    });

    return { appName, btHealth, nodeHealth, scorecardRows, exceptions };
  });
}

/**
 * Build a human-readable Telegram caption from scraped metrics.
 * @param {object} metrics
 * @returns {string}
 */
function buildCaption(metrics) {
  const ts = new Date().toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' });
  const lines = [
    `📊 *AppDynamics* - ${metrics.appName || 'N/A'}`,
    `🕐 ${ts} WIB`,
    '',
  ];

  if (metrics.btHealth)   lines.push(`🔹 BT Health: ${metrics.btHealth}`);
  if (metrics.nodeHealth) lines.push(`🔹 Node Health: ${metrics.nodeHealth}`);

  if (metrics.scorecardRows && metrics.scorecardRows.length > 0) {
    lines.push('', '📋 *Transaction Scorecard*');
    metrics.scorecardRows.forEach((row) => lines.push(`  • ${row}`));
  }

  if (metrics.exceptions && metrics.exceptions.length > 0) {
    lines.push('', '⚠️ *Exceptions*');
    metrics.exceptions.forEach((row) => lines.push(`  • ${row}`));
  }

  return lines.join('\n');
}
// ─── DB Metrics Scraper ───────────────────────────────────────────────────────

/**
 * Scrape key metrics from the AppDynamics DB Monitoring Server Dashboard.
 * @param {import('playwright').Page} page
 * @returns {object} DB metrics object
 */
async function scrapeDbMetrics(page) {
  return await page.evaluate(() => {
    const t = (el) => (el ? el.innerText.trim().replace(/\s+/g, ' ') : null);

    const card = document.querySelector('.database-card-container');
    if (!card) return { dbName: 'N/A', health: 'N/A', dbType: 'N/A', totalTime: 'N/A', totalExecution: 'N/A' };

    const dbName = t(card.querySelector('.database-card-title.left-padding-title')) || 'N/A';
    const health = t(card.querySelector('.server-health .database-card-title')) || 'N/A';

    // Extract each card-block by its label text
    let dbType = 'N/A', totalTime = 'N/A', totalExecution = 'N/A';
    card.querySelectorAll('.card-block').forEach((block) => {
      const label = t(block.querySelector('.status-label'));
      const value = t(block.querySelector('.database-card-title'));
      if (!label || !value) return;
      if (label.includes('Database Type'))        dbType         = value;
      if (label.includes('Total Time'))           totalTime      = value;
      if (label.includes('Total Execution'))      totalExecution = value;
    });

    return { dbName, health, dbType, totalTime, totalExecution };
  });
}

/**
 * Build a human-readable Telegram caption from DB metrics.
 * @param {object} metrics
 * @returns {string}
 */
function buildDbCaption(metrics) {
  const ts = new Date().toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' });
  const healthIcon = (metrics.health || '').toUpperCase() === 'NORMAL' ? '🟢' : '🔴';
  const lines = [
    `🗄️ *AppDynamics DB* - ${metrics.dbName}`,
    `🕐 ${ts} WIB`,
    '',
    `${healthIcon} Health: ${metrics.health}`,
    `🔹 DB Type: ${metrics.dbType}`,
    `⏱️ Total Time in DB: ${metrics.totalTime}`,
    `🔢 Total Execution: ${metrics.totalExecution}`,
  ];

  return lines.join('\n');
}

// ─── Screenshot ───────────────────────────────────────────────────────────────

/**
 * Navigate to a dashboard URL, wait for it to render, scrape metrics,
 * then take a screenshot clipped to the actual content (no white space).
 * @param {import('playwright').Page} page
 * @param {string} dashboardUrl  - URL of the dashboard to capture
 * @param {string} screenshotFile - File path to save the screenshot
 * @param {string} [dashboardType='app'] - 'app' or 'db'
 * @returns {object} scraped metrics
 */
async function takeScreenshot(page, dashboardUrl, screenshotFile, dashboardType = 'app') {
  const { timeout } = CONFIG;

  console.log(`[Screenshot] Navigating to: ${dashboardUrl}`);
  await page.goto(dashboardUrl, { waitUntil: 'networkidle', timeout });

  if (dashboardType === 'db') {
    // Wait for the DB dashboard card to appear
    await page.waitForSelector('.database-card-container', {
      state: 'visible',
      timeout,
    }).catch(() => console.warn('[Screenshot] DB card not found, proceeding anyway.'));
  } else {
    // Wait for the app dashboard panel to be fully visible
    await page.waitForSelector('.adsDashboardRightSidePanelTabs', {
      state: 'visible',
      timeout,
    }).catch(() => console.warn('[Screenshot] Dashboard panel not found, proceeding anyway.'));
  }

  // Wait for chart/widget rendering
  await page.waitForTimeout(4000);

  // Measure actual rendered content height to clip out empty whitespace
  const contentHeight = await page.evaluate(() => {
    const body = document.body;
    const html = document.documentElement;
    return Math.max(
      body.scrollHeight, body.offsetHeight,
      html.clientHeight, html.scrollHeight, html.offsetHeight
    );
  });

  const viewportWidth = page.viewportSize().width;
  const clipHeight = Math.min(contentHeight, 1800);

  console.log(`[Screenshot] Content height: ${contentHeight}px → clipping to ${clipHeight}px`);

  console.log('[Screenshot] Scraping metrics…');
  const metrics = dashboardType === 'db'
    ? await scrapeDbMetrics(page)
    : await scrapeMetrics(page);
  console.log('[Screenshot] Metrics:', JSON.stringify(metrics, null, 2));

  console.log('[Screenshot] Taking screenshot…');
  await page.screenshot({
    path: screenshotFile,
    clip: { x: 0, y: 0, width: viewportWidth, height: clipHeight },
  });
  console.log(`[Screenshot] Saved to ${screenshotFile}`);

  return metrics;
}

// ─── Telegram ─────────────────────────────────────────────────────────────────

/**
 * Send a photo to Telegram using sendPhoto Bot API endpoint.
 * Caption supports Markdown (parse_mode=Markdown), max 1024 chars.
 * If caption exceeds limit, it will be truncated automatically.
 * @param {string} filePath - Local path to the screenshot
 * @param {string} [caption]
 */
async function sendTelegram(filePath, caption = 'AppDynamics Dashboard Screenshot') {
  const { telegramToken, telegramChatId, telegramThreadId } = CONFIG;

  if (!telegramToken || !telegramChatId) {
    throw new Error('TELEGRAM_TOKEN or TELEGRAM_CHAT_ID is not set in environment variables.');
  }

  // Telegram sendPhoto caption limit is 1024 characters
  const MAX_CAPTION = 1024;
  const safeCaption = caption.length > MAX_CAPTION
    ? caption.slice(0, MAX_CAPTION - 3) + '...'
    : caption;

  const url = `https://api.telegram.org/bot${telegramToken}/sendPhoto`;

  // First attempt: with Markdown formatting
  try {
    console.log('[Telegram] Sending screenshot to Telegram…');
    const form = new FormData();
    form.append('chat_id', telegramChatId);
    if (telegramThreadId) form.append('message_thread_id', telegramThreadId);
    form.append('caption', safeCaption);
    form.append('parse_mode', 'Markdown');
    form.append('photo', fs.createReadStream(filePath));

    const response = await axios.post(url, form, {
      headers: form.getHeaders(),
      timeout: 30000,
    });

    if (response.data.ok) {
      console.log('[Telegram] Screenshot sent successfully.');
      return;
    }
    console.warn('[Telegram] API returned not-ok:', JSON.stringify(response.data));
  } catch (err) {
    console.warn(`[Telegram] Markdown request failed (${err.response?.status ?? err.message}), retrying plain text…`);
  }

  // Fallback: retry without Markdown parse_mode
  console.log('[Telegram] Retrying without Markdown formatting…');
  const formPlain = new FormData();
  formPlain.append('chat_id', telegramChatId);
  if (telegramThreadId) formPlain.append('message_thread_id', telegramThreadId);
  formPlain.append('caption', safeCaption);
  formPlain.append('photo', fs.createReadStream(filePath));

  const retry = await axios.post(url, formPlain, {
    headers: formPlain.getHeaders(),
    timeout: 30000,
  });

  if (retry.data.ok) {
    console.log('[Telegram] Screenshot sent successfully (plain text fallback).');
  } else {
    throw new Error(`Telegram API error: ${JSON.stringify(retry.data)}`);
  }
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

// ─── Main Orchestrator ────────────────────────────────────────────────────────

async function main() {
  console.log('='.repeat(60));
  console.log(' AppDynamics Automation – starting…');
  console.log('='.repeat(60));

  const session = loadSession();

  const browser = await chromium.launch({ headless: CONFIG.headless });
  const context = await browser.newContext({
    ...(session ? { storageState: session } : {}),
    viewport: { width: 1440, height: 900 },
  });
  const page = await context.newPage();

  // No zoom injection here – zoom is applied after page load in takeScreenshot

  // Set default timeout for all actions
  page.setDefaultTimeout(CONFIG.timeout);

  let loggedIn = false;

  try {
    // ── Check if existing session is still valid ──────────────────────────
    if (session) {
      console.log('[Auth] Verifying stored session…');
      await page.goto(CONFIG.dashboards[0].url, { waitUntil: 'networkidle', timeout: CONFIG.timeout });
      loggedIn = await checkLogin(page);
    }

    // ── If not authenticated, attempt login with retries ──────────────────
    if (!loggedIn) {
      for (let attempt = 1; attempt <= CONFIG.maxRetries; attempt++) {
        console.log(`[Login] Attempt ${attempt} of ${CONFIG.maxRetries}…`);
        try {
          loggedIn = await doLogin(page);
          if (loggedIn) {
            await saveSession(context);
            break;
          }
        } catch (err) {
          console.error(`[Login] Attempt ${attempt} threw an error: ${err.message}`);
          if (attempt === CONFIG.maxRetries) {
            throw new Error(`All ${CONFIG.maxRetries} login attempts failed. Aborting.`);
          }
          // Wait a moment before retrying
          await page.waitForTimeout(3000);
        }
      }
    }

    if (!loggedIn) {
      throw new Error('Could not authenticate after maximum retries.');
    }

    // ── Report each dashboard sequentially ───────────────────────────────────
    for (const dashboard of CONFIG.dashboards) {
      console.log(`\n${'─'.repeat(60)}`);
      console.log(` Reporting: ${dashboard.name}`);
      console.log(`${'─'.repeat(60)}`);

      try {
        const metrics = await takeScreenshot(page, dashboard.url, dashboard.screenshotFile, dashboard.type || 'app');
        const caption = dashboard.type === 'db' ? buildDbCaption(metrics) : buildCaption(metrics);
        await sendTelegram(dashboard.screenshotFile, caption);
        console.log(`[Done] ${dashboard.name} reported successfully.`);
      } catch (dashErr) {
        // Non-fatal: log error and continue to next dashboard
        console.error(`[ERROR] Failed to report ${dashboard.name}: ${dashErr.message}`);
        try {
          const errShot = path.resolve(__dirname, `error_debug_${dashboard.name.replace(/\s+/g, '_')}.png`);
          await page.screenshot({ path: errShot, fullPage: true });
          console.log(`[Debug] Error screenshot: ${errShot}`);
        } catch (_) { /* ignore */ }
      }
    }

    // Tag users once at the end
    await sendTagUsersMessage();

    console.log('='.repeat(60));
    console.log(' Done!');
    console.log('='.repeat(60));
  } catch (err) {
    console.error('[FATAL]', err.message);
    // Attempt to capture an error screenshot for diagnostics
    try {
      const errShot = path.resolve(__dirname, 'error_debug.png');
      await page.screenshot({ path: errShot, fullPage: true });
      console.log(`[Debug] Error screenshot saved to ${errShot}`);
    } catch (_) { /* ignore secondary errors */ }
    process.exitCode = 1;
  } finally {
    await browser.close();
  }
}

main();
