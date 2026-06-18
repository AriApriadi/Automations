require('dotenv').config({ path: require('path').resolve(__dirname, '../../.env') });
const { chromium } = require('playwright');
const axios = require('axios');
const fs = require('fs');
const path = require('path');
const FormData = require('form-data');

// Konfigurasi Environment Variable
const TELEGRAM_TOKEN = process.env.TELEGRAM_TOKEN;
const CAPTCHA_BOT_TOKEN = process.env.CAPTCHA_BOT || TELEGRAM_TOKEN;
const CAPTCHA_BOT_NAME = process.env.CAPTCHA_BOT_NAME || 'CAPTCHA bot';
const RAW_CHAT_ID = process.env.HC_CHAT_ID || process.env.CHAT_ID || process.env.TELEGRAM_CHAT_ID || '';
// Support topic format: "chatId_threadId"
const CHAT_ID = RAW_CHAT_ID.includes('_') ? RAW_CHAT_ID.split('_')[0] : RAW_CHAT_ID;
const MESSAGE_THREAD_ID = RAW_CHAT_ID.includes('_') ? RAW_CHAT_ID.split('_')[1] : null;
const USERNAME = process.env.HC_USERNAME || process.env.USERNAME;
const PASSWORD = process.env.HC_PASSWORD || process.env.PASSWORD;
const LOGIN_URL = process.env.HC_LOGIN_URL || process.env.LOGIN_URL;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;

// Support multiple dashboard URLs via HC_DASHBOARD_URLS (comma-separated app codes)
// or single HC_DASHBOARD_URL
const BASE_HC_URL = 'https://support-tools-qa.telkom.co.id/tools/public/supporttools/f/haca/';
const DASHBOARD_URLS = process.env.HC_DASHBOARD_URLS
  ? process.env.HC_DASHBOARD_URLS.split(',').map(entry => entry.trim()).filter(Boolean).map(entry => {
      if (entry.startsWith('http')) return { name: entry.toUpperCase(), url: entry };
      const [app, page = 'index'] = entry.split(':').map(s => s.trim());
      return {
        name: app.toUpperCase(),
        url: `${BASE_HC_URL}${page}?aps=${app}`
      };
    })
  : [{ name: 'DEFAULT', url: process.env.HC_DASHBOARD_URL || process.env.DASHBOARD_URL }];

// Keep single DASHBOARD_URL for login check compatibility
const DASHBOARD_URL = DASHBOARD_URLS[0].url;

const TELEGRAM_TAG_USERS = process.env.TELEGRAM_TAG_USERS
  ? process.env.TELEGRAM_TAG_USERS.split(',').map(u => u.trim()).filter(Boolean)
  : [];

// File untuk menyimpan session
const SESSION_FILE = path.resolve(__dirname, '../../sessions/hctools-auth.json');

// Offset update Telegram terakhir untuk polling getUpdates
let lastUpdateId = 0;

/**
 * Solve CAPTCHA using Tesseract OCR (offline, no API key needed).
 * @param {string} imagePath - Path to the CAPTCHA image
 * @returns {Promise<string|null>} Solved CAPTCHA text or null if failed
 */
const solveCaptchaWithTesseract = async (imagePath) => {
    try {
        console.log('[OCR-Tesseract] Solving CAPTCHA with Tesseract...');
        const { execSync } = require('child_process');
        // Run tesseract with single line mode (--psm 7) for CAPTCHA-like text
        const result = execSync(
            `tesseract "${imagePath}" stdout --psm 7 -c tessedit_char_whitelist=abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789`,
            { encoding: 'utf-8', timeout: 10000 }
        ).trim();

        if (result && result.length >= 2 && result.length <= 10) {
            console.log(`[OCR-Tesseract] ✅ CAPTCHA solved: ${result}`);
            return result;
        }
        console.warn(`[OCR-Tesseract] ⚠️ Result not valid: "${result}"`);
        return null;
    } catch (err) {
        console.error('[OCR-Tesseract] ❌ Failed:', err.message);
        return null;
    }
};

/**
 * Solve CAPTCHA using Gemini Vision API (OCR).
 * @param {string} imagePath - Path to the CAPTCHA image
 * @returns {Promise<string|null>} Solved CAPTCHA text or null if failed
 */
const solveCaptchaWithOCR = async (imagePath) => {
    if (!GEMINI_API_KEY) {
        console.log('[OCR] GEMINI_API_KEY not set, skipping OCR.');
        return null;
    }

    try {
        console.log('[OCR] Solving CAPTCHA with Gemini Vision...');
        const imageBuffer = fs.readFileSync(imagePath);
        const base64Image = imageBuffer.toString('base64');

        const response = await axios.post(
            `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${GEMINI_API_KEY}`,
            {
                contents: [{
                    parts: [
                        {
                            text: 'Read the CAPTCHA text in this image. Return ONLY the exact characters you see, nothing else. No explanation, no quotes, just the raw text.'
                        },
                        {
                            inlineData: {
                                mimeType: 'image/png',
                                data: base64Image
                            }
                        }
                    ]
                }]
            },
            { timeout: 15000 }
        );

        const text = response.data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
        if (text) {
            console.log(`[OCR] ✅ CAPTCHA solved: ${text}`);
            return text;
        }
        console.warn('[OCR] ⚠️ Empty response from Gemini.');
        return null;
    } catch (err) {
        console.error('[OCR] ❌ Gemini OCR failed:', err.response?.data?.error?.message || err.message);
        return null;
    }
};

/**
 * Clear webhook dan force-release polling lock sebelum mulai polling.
 * Mencegah 409 Conflict jika ada instance lain yang masih polling.
 */
const clearWebhook = async (botToken = TELEGRAM_TOKEN, botName = 'Telegram bot') => {
    try {
        console.log(`[Telegram] Releasing any active polling lock for ${botName}...`);

        // Step 1: deleteWebhook + drop pending updates (lebih kuat dari setWebhook kosong)
        await axios.post(`https://api.telegram.org/bot${botToken}/deleteWebhook`, {
            drop_pending_updates: true,
        }, { timeout: 10000 });

        // Step 2: getUpdates timeout=0 untuk "merebut" dan langsung melepas lock
        // Ini memaksa Telegram menutup session long-poll sebelumnya
        await axios.get(`https://api.telegram.org/bot${botToken}/getUpdates`, {
            params: { offset: -1, timeout: 0 },
            timeout: 10000,
        }).catch(() => {}); // Abaikan error di sini, tujuan hanya melepas lock

        // Step 3: Jeda kecil agar Telegram selesai menutup sesi lama
        await new Promise(r => setTimeout(r, 2000));

        console.log(`[Telegram] ✅ Polling lock for ${botName} released, ready to poll.`);
    } catch (err) {
        console.warn('[Telegram] ⚠️ Could not release polling lock:', err.message);
    }
};

/**
 * Utility untuk menunggu input CAPTCHA dari Telegram via bot API polling
 * @param {number} sentMessageId - ID pesan gambar CAPTCHA yang dikirim
 * @returns {Promise<string>} text input dari user
 */
const waitCaptchaFromTelegram = async (sentMessageId) => {
    console.log(`⏳ Menunggu Anda membalas (reply) gambar CAPTCHA dari ${CAPTCHA_BOT_NAME} di Telegram...`);

    // Clear webhook DULU sebelum polling dimulai
    await clearWebhook(CAPTCHA_BOT_TOKEN, CAPTCHA_BOT_NAME);

    // Catat waktu mulai agar hanya memproses pesan baru pada sesi CAPTCHA ini.
    const waitStartedAt = Math.floor(Date.now() / 1000);
    const maxWaitMs = 180000;
    const startedMs = Date.now();

    return new Promise((resolve, reject) => {
        let isResolved = false; // Guard flag - jangan reject kalau sudah resolve

        const pollInterval = setInterval(async () => {
            try {
                const response = await axios.get(`https://api.telegram.org/bot${CAPTCHA_BOT_TOKEN}/getUpdates`, {
                    params: { offset: lastUpdateId + 1, timeout: 5 }
                });

                const updates = response.data.result;
                for (const update of updates) {
                    lastUpdateId = update.update_id;
                    const msg = update.message;

                    if (msg && msg.chat.id.toString() === CHAT_ID && msg.text) {
                        const isReplyToCaptcha = !!(msg.reply_to_message && msg.reply_to_message.message_id === sentMessageId);
                        const isFreshMessage = msg.date >= waitStartedAt;

                        // Terima jika: reply langsung ke foto CAPTCHA, atau fallback pesan baru di chat yang sama.
                        if (isReplyToCaptcha || isFreshMessage) {
                            console.log(`📩 Menerima CAPTCHA dari Telegram: ${msg.text}`);
                            clearInterval(pollInterval);
                            isResolved = true;
                            resolve(msg.text.trim());
                            return;
                        }
                    }
                }

                if (Date.now() - startedMs > maxWaitMs) {
                    clearInterval(pollInterval);
                    if (!isResolved) {
                        isResolved = true;
                        reject(new Error('Timeout menunggu CAPTCHA dari Telegram lebih dari 180 detik.'));
                    }
                    return;
                }
            } catch (error) {
                clearInterval(pollInterval);
                
                // Jangan reject kalau sudah resolve
                if (isResolved) return;
                
                // Handle 409 Conflict: bot polling conflict
                if (error.response?.status === 409 || error.message?.includes('409') || error.message?.includes('Conflict')) {
                    const errMsg = `
⚠️  ERROR 409 - TELEGRAM BOT CONFLICT
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
Ada instance lain yang sedang polling getUpdates dengan token yang sama!

SOLUSI:
1. Hentikan semua process script yang sedang berjalan (HC_tools, Appdyn, OKD, OKD_JTN)
2. Tunggu 10 detik agar Telegram melepas lock
3. Jalankan ulang script ini saja

COMMAND (PowerShell):
  taskkill /F /IM node.exe      # Hentikan semua node process
  Start-Sleep -Seconds 10         # Tunggu 10 detik
  node index.js                    # Run ulang

ATAU gunakan webhook mode (advanced):
  Hubungi admin untuk switch dari polling ke webhook mode
`;
                    console.error(errMsg);
                    if (!isResolved) {
                        isResolved = true;
                        reject(new Error(errMsg));
                    }
                    return;
                }
                
                // Debug: log full error untuk troubleshooting
                console.error('\n[DEBUG] Full Error Object:', {
                    status: error.response?.status,
                    statusText: error.response?.statusText,
                    errorCode: error.code,
                    message: error.message,
                    data: error.response?.data
                });
                
                if (!isResolved) {
                    isResolved = true;
                    reject(error);
                }
            }
        }, 2000); // Polling setiap 2 detik
    });
};

/**
 * Utility untuk mengirim pesan atau gambar ke Telegram
 * @param {string} message - Pesan/caption untuk dikirim
 * @param {string|null} imagePath - Path ke file gambar (opsional)
 * @param {string} botToken - Token bot Telegram yang digunakan
 * @returns {Promise<number|null>} ID pesan yang terkirim (message_id)
 */
const sendTelegram = async (message, imagePath = null, botToken = TELEGRAM_TOKEN) => {
    try {
        let response;
        if (imagePath && fs.existsSync(imagePath)) {
            // First attempt: with Markdown
            try {
                const form = new FormData();
                form.append('chat_id', CHAT_ID);
                if (MESSAGE_THREAD_ID) form.append('message_thread_id', MESSAGE_THREAD_ID);
                if (message) {
                    form.append('caption', message);
                    form.append('parse_mode', 'Markdown');
                }
                form.append('photo', fs.createReadStream(imagePath));

                response = await axios.post(`https://api.telegram.org/bot${botToken}/sendPhoto`, form, {
                    headers: form.getHeaders(),
                });

                if (!response.data.ok) throw new Error('API returned not-ok');
                console.log('✅ Gambar berhasil dikirim ke Telegram.');
            } catch (mdErr) {
                // Fallback: plain text, tanpa parse_mode (jangan strip underscore agar @mention tetap utuh)
                console.warn(`⚠️ Markdown gagal (${mdErr.response?.status ?? mdErr.message}), retry plain text…`);
                const formPlain = new FormData();
                formPlain.append('chat_id', CHAT_ID);
                if (MESSAGE_THREAD_ID) formPlain.append('message_thread_id', MESSAGE_THREAD_ID);
                if (message) {
                    formPlain.append('caption', message);
                }
                formPlain.append('photo', fs.createReadStream(imagePath));

                response = await axios.post(`https://api.telegram.org/bot${botToken}/sendPhoto`, formPlain, {
                    headers: formPlain.getHeaders(),
                });
                console.log('✅ Gambar berhasil dikirim ke Telegram (plain text).');
            }
        } else {
            const payload = {
                chat_id: CHAT_ID,
                text: message,
            };
            if (MESSAGE_THREAD_ID) payload.message_thread_id = MESSAGE_THREAD_ID;
            response = await axios.post(`https://api.telegram.org/bot${botToken}/sendMessage`, payload);
            console.log('✅ Pesan berhasil dikirim ke Telegram.');
        }
        return response.data.result.message_id;
    } catch (error) {
        console.error('❌ Gagal mengirim ke Telegram:', error.response?.data || error.message);
        return null;
    }
};

/**
 * Fungsi untuk mengambil screenshot elemen tertentu atau full page
 * @param {import('playwright').Page} page - Objek Playwright Page
 * @param {string|null} elementSelector - Selector CSS (opsional)
 * @param {string} filePath - Path file untuk disimpan
 * @param {boolean} fullPage - Apakah ingin screenshot full page
 */
const takeScreenshot = async (page, elementSelector = null, filePath = 'screenshot.png', fullPage = false) => {
    try {
        if (elementSelector) {
            const element = await page.waitForSelector(elementSelector, { timeout: 15000 });
            await element.screenshot({ path: filePath });
        } else {
            await page.screenshot({ path: filePath, fullPage });
        }
        console.log(`✅ Screenshot disimpan di ${filePath}`);
    } catch (error) {
        console.error(`❌ Gagal mengambil screenshot (${filePath}):`, error.message);
        throw error; // Lempar error ke parent function untuk ditangani
    }
};

/**
 * Fungsi untuk melakukan flow login (mengisi form, kirim captcha ke telegram, nunggu input)
 * @param {import('playwright').Page} page 
 * @returns {Promise<boolean>} Status berhasil/gagal
 */
const doLogin = async (page) => {
    let attempts = 0;
    const maxAttempts = 3;

    while (attempts < maxAttempts) {
        attempts++;
        console.log(`\n🔄 Percobaan login ke-${attempts} dari ${maxAttempts}`);

        try {
            console.log(`🌐 Membuka halaman login: ${LOGIN_URL}`);
            await page.goto(LOGIN_URL, { waitUntil: 'networkidle' });
            
            // DEBUG: Log current URL dan page title
            console.log(`[DEBUG] Current URL setelah goto: ${page.url()}`);
            
            // Cek apakah session sudah aktif walau belum di dashboard target.
            const isAlreadyOnDashboard = await page.locator('.row.bg-white').isVisible().catch(() => false);
            if (isAlreadyOnDashboard) {
                console.log('✅ Terdeteksi sudah di dashboard (login redirect berhasil).');
                return true;
            }

            // ⚠️ SESUAIKAN SELECTOR INI DENGAN WEBSITE TARGET ⚠️
            const selectors = {
                username: 'input[name="code"]',    // Ganti dengan selector username yg sesuai
                password: 'input[name="password"]',    // Ganti dengan selector password yg sesuai
                captchaImg: '#captchaImg',       // Ganti dengan selector gambar CAPTCHA
                captchaInput: 'input[name="captcha"]', // Ganti dengan selector input CAPTCHA
                submitBtn: 'button[type="submit"]',    // Ganti dengan selector tombol login
                errorAlert: '.alert-danger'            // Ganti dengan selector pesan error login (jika ada)
            };

            const loginFieldVisible = await page.locator(selectors.username).isVisible().catch(() => false);
            if (!loginFieldVisible) {
                console.log('ℹ️ Form login tidak muncul. Mencoba buka DASHBOARD_URL langsung...');
                await page.goto(DASHBOARD_URL, { waitUntil: 'networkidle' });

                const dashboardLoaded = await page.locator('.row.bg-white').isVisible().catch(() => false);
                if (dashboardLoaded || page.url().includes(DASHBOARD_URL)) {
                    console.log('✅ Session aktif. Berhasil masuk ke DASHBOARD_URL tanpa login ulang.');
                    return true;
                }

                throw new Error('Form login tidak muncul dan DASHBOARD_URL juga belum terbuka.');
            }

            // Isi username dan password
            console.log('✍️ Mengisi username dan password...');
            await page.fill(selectors.username, USERNAME);
            await page.fill(selectors.password, PASSWORD);

            // Screenshot CAPTCHA dan solve dengan OCR
            console.log('📸 Mengambil gambar CAPTCHA...');
            const captchaPath = 'captcha.png';
            await takeScreenshot(page, selectors.captchaImg, captchaPath);

            // Try Tesseract OCR first (offline)
            let captchaText = await solveCaptchaWithTesseract(captchaPath);

            // Fallback to Gemini OCR if Tesseract fails
            if (!captchaText) {
                captchaText = await solveCaptchaWithOCR(captchaPath);
            }

            // Final fallback to Telegram manual input
            if (!captchaText) {
                console.log('[OCR] Semua OCR gagal. Fallback ke Telegram...');
                const sentMsgId = await sendTelegram('🔑 OCR gagal. Mohon reply pesan ini dengan mengetik CAPTCHA:', captchaPath, CAPTCHA_BOT_TOKEN);
                captchaText = await waitCaptchaFromTelegram(sentMsgId);
            } else {
                // Notify via Telegram that OCR solved it
                await sendTelegram(`🤖 CAPTCHA solved by OCR: ${captchaText}`, captchaPath);
            }

            // Isi field CAPTCHA
            console.log('✍️ Mengisi CAPTCHA...');
            await page.fill(selectors.captchaInput, captchaText);

            // Submit login dan tunggu navigasi
            console.log('🚀 Submit form login...');
            await Promise.all([
                // Kita gunakan catch() agar jika navigasi tidak terjadi tapi elemen dashboard muncul, script tidak crash
                page.waitForNavigation({ waitUntil: 'networkidle', timeout: 15000 }).catch(() => { }),
                page.click(selectors.submitBtn)
            ]);

            // Tunggu sebentar untuk membiarkan website proses login atau nampilkan pesan error
            await page.waitForTimeout(3000);

            // Cek apakah login berhasil dengan melihat URL atau mengecek elemen error
            const isError = await page.$(selectors.errorAlert);

            if (isError) {
                const errorText = await page.textContent(selectors.errorAlert);
                console.log(`⚠️ Login Gagal: ${errorText.trim()}`);
                await sendTelegram(`⚠️ Login Gagal: ${errorText.trim()}`);
            } else if (page.url().includes(DASHBOARD_URL) || !page.url().includes(LOGIN_URL)) {
                // Jika URL sudah tidak di halaman login lagi / berada di dashboard URL
                console.log('✅ Login berhasil!');
                return true;
            } else {
                console.log('⚠️ Status setelah submit kurang jelas, mencoba membuka Dashboard...');
                await page.goto(DASHBOARD_URL, { waitUntil: 'networkidle' });
                if (page.url().includes(DASHBOARD_URL)) {
                    console.log('✅ Login berhasil dikonfirmasi!');
                    return true;
                } else {
                    console.log('⚠️ Halaman masih bukan Dashboard, login dianggap gagal.');
                }
            }

        } catch (error) {
            console.error(`❌ Error pada percobaan ke-${attempts}:`, error.message);
            
            // Jika error 409, stop jangan retry
            const is409 = error.response?.status === 409 || error.message?.includes('409') || error.message?.includes('Conflict');
            if (is409) {
                console.error('\n⚠️  ERROR 409 DETECTED – Stopping retry loop.');
                console.error('Bot polling conflict! Ada instance lain polling dengan token yang sama.\n');
                attempts = maxAttempts;
                return false;
            }
        }

        if (attempts < maxAttempts) {
            console.log('⏳ Menunggu 5 detik sebelum percobaan ulang...');
            try {
                await page.waitForTimeout(5000);
            } catch (waitErr) {
                console.warn('⚠️ Page ditutup saat menunggu retry, membatalkan percobaan lebih lanjut.');
                return false;
            }
        }
    }

    return false; // Gagal setelah max attempts
};

/**
 * Fungsi utama untuk inisialisasi browser, ngecek session, dan manage flow
 */
const checkLogin = async () => {
    console.log('🚀 Memulai Script Playwright...');

    if (!TELEGRAM_TOKEN || !CHAT_ID || !USERNAME || !PASSWORD || !LOGIN_URL || !DASHBOARD_URL) {
        console.error('❌ Environment Variables (.env) belum lengkap! Silakan periksa file .env.');
        process.exit(1);
    }

    let contextOptions = {};

    // Cek keberadaan file auth.json untuk session
    if (fs.existsSync(SESSION_FILE)) {
        console.log('📁 Ditemukan auth.json, menggunakan session lama...');
        contextOptions.storageState = SESSION_FILE;
    } else {
        console.log('📁 Tidak ditemukan auth.json, akan memulai session baru.');
    }

    const browser = await chromium.launch({
        headless: process.env.HEADLESS !== 'false',
        args: ['--no-sandbox', '--disable-setuid-sandbox']
    });

    try {
        const context = await browser.newContext(contextOptions);
        const page = await context.newPage();

        console.log(`🌐 Mengakses URL Dashboard untuk cek session: ${DASHBOARD_URL}`);
        await page.goto(DASHBOARD_URL, { waitUntil: 'networkidle' });

        // Cek session dengan 3 indikator:
        // 1. Ada form login → belum/tidak login
        // 2. Ada teks "session has expired" → session expired page
        // 3. TIDAK ada elemen dashboard (.row.bg-white) → session tidak valid
        const isLoginFormPresent = await page.$('input[name="code"]');
        const isSessionExpired = await page.$('text=session has expired')
          .then(el => !!el).catch(() => false);
        const isDashboardLoaded = await page.locator('.row.bg-white').isVisible()
          .catch(() => false);

        const needLogin = isLoginFormPresent || isSessionExpired || !isDashboardLoaded;

        if (needLogin) {
            if (isSessionExpired) {
                console.log('⚠️ Halaman "Session Expired" terdeteksi. Memulai ulang login...');
            } else if (isLoginFormPresent) {
                console.log('⚠️ Form login terdeteksi. Memulai flow login...');
            } else {
                console.log('⚠️ Elemen dashboard tidak ditemukan. Session tidak valid, memulai login...');
            }

            const loginSuccess = await doLogin(page);

            if (!loginSuccess) {
                console.error('❌ Gagal login setelah beberapa kali percobaan. Menghentikan script.');
                await sendTelegram('❌ Bot gagal login setelah 3 percobaan.');
                await browser.close();
                return;
            }

            // Simpan state session ke auth.json agar next execution ga perlu login lagi
            await context.storageState({ path: SESSION_FILE });
            console.log(`💾 Session berhasil disimpan ke ${SESSION_FILE}`);

            // Pindah ke dashboard setelah login sukses
            console.log(`🌐 Membuka Dashboard: ${DASHBOARD_URL}`);
            await page.goto(DASHBOARD_URL, { waitUntil: 'networkidle' });
        } else {
            console.log('✅ Session masih valid! Dashboard element ditemukan.');
        }

        // --- Helper Function untuk Ekstrak & Kirim Report ---
        const sendReport = async (siteName) => {
            const resultPath = `result_${siteName.toLowerCase()}.png`;
            console.log(`📸 Mengambil screenshot halaman Dashboard (${siteName})...`);
            await takeScreenshot(page, null, resultPath, true);

            // Ekstrak text dari dalam card untuk dijadikan caption
            let cardText = '';
            try {
                console.log(`📝 Mengambil text dari dalam card (${siteName})...`);
                await page.waitForSelector('.row.bg-white', { timeout: 5000 });
                cardText = await page.innerText('.row.bg-white');
            } catch (err) {
                console.log(`⚠️ Elemen card tidak ditemukan untuk ${siteName}, skip ambil text.`);
            }

            // Build caption: info + data dalam 1 pesan
            const ts = new Date().toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' });
            let caption = `📝 Report Health Check - ${siteName}\n🕐 ${ts} WIB`;
            if (cardText && cardText.trim()) {
                const textToSend = cardText.length > 800 ? cardText.substring(0, 800) + '...' : cardText.trim();
                caption += `\n\n${textToSend}`;
            }

            // Kirim screenshot + caption dalam 1 pesan
            await sendTelegram(caption, resultPath);
        };

        // Loop semua aplikasi dari DASHBOARD_URLS
        for (const app of DASHBOARD_URLS) {
            console.log(`\n${'─'.repeat(50)}`);
            console.log(` 📋 Reporting: ${app.name}`);
            console.log(`${'─'.repeat(50)}`);
            
            try {
                console.log(`🌐 Navigating to ${app.name}: ${app.url}`);
                await page.goto(app.url, { waitUntil: 'networkidle' });
                await page.waitForTimeout(3000);
                
                await sendReport(app.name);
            } catch (appErr) {
                console.error(`⚠️ Error reporting ${app.name}: ${appErr.message}`);
            }
        }

        if (TELEGRAM_TAG_USERS.length > 0) {
            await sendTelegram(TELEGRAM_TAG_USERS.join(' '));
        }

    } catch (error) {
        console.error('❌ Terjadi kesalahan kritikal:', error.message);
        
        // Simpan screenshot debug hanya secara lokal (dengan guard check)
        try {
            if (page && !page.isClosed?.()) {
                const debugScreenshot = path.resolve(__dirname, 'debug_error.png');
                await page.screenshot({ path: debugScreenshot, fullPage: true }).catch(() => {});
                console.log(`[DEBUG] Screenshot error disimpan lokal: ${debugScreenshot}`);
            }
        } catch (debugErr) {
            console.error('[DEBUG] Failed to send debug info:', debugErr.message);
        }
        
        try {
            await sendTelegram(`❌ Bot mengalami error kritikal: ${error.message}`);
        } catch (teleErr) {
            console.error('[Telegram] Error sending error notification:', teleErr.message);
        }
    } finally {
        try {
            if (browser) {
                await browser.close();
            }
        } catch (closeErr) {
            console.warn('⚠️ Browser close error:', closeErr.message);
        }
        console.log('🛑 Browser ditutup. Script selesai.');
    }
};

// Eksekusi fungsi utama
checkLogin();
