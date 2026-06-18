/**
 * AgentIn Automation Scheduler
 * 
 * Menjalankan automation scripts secara terjadwal menggunakan node-cron.
 * Script dijalankan bergantian untuk menghemat resource (2GB RAM VPS).
 * 
 * Schedule default:
 * - Appdyn:   Setiap jam 07:00, 12:00, 17:00 WIB (3x sehari)
 * - OKD STL:  Setiap jam 07:30, 13:00 WIB (2x sehari)
 * - OKD JTN:  Setiap jam 08:00, 14:00 WIB (2x sehari)
 * - HC_tools: Manual trigger only (butuh CAPTCHA)
 * 
 * Semua waktu dalam timezone Asia/Jakarta (WIB)
 */

require('dotenv').config();
const cron = require('node-cron');
const { spawn } = require('child_process');
const path = require('path');
const axios = require('axios');

// ─── Configuration ────────────────────────────────────────────────────────────

const TELEGRAM_TOKEN = process.env.TELEGRAM_TOKEN;
const TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID;

const SCHEDULES = {
  appdyn: process.env.CRON_APPDYN || '0 7,12,17 * * *',
  okd: process.env.CRON_OKD || '30 7,13 * * *',
  okdJtn: process.env.CRON_OKD_JTN || '0 8,14 * * *',
};

// ─── Helpers ──────────────────────────────────────────────────────────────────

function log(tag, message) {
  const ts = new Date().toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' });
  console.log(`[${ts}] [${tag}] ${message}`);
}

async function notifyTelegram(message) {
  if (!TELEGRAM_TOKEN || !TELEGRAM_CHAT_ID) return;
  try {
    await axios.post(`https://api.telegram.org/bot${TELEGRAM_TOKEN}/sendMessage`, {
      chat_id: TELEGRAM_CHAT_ID,
      text: message,
      parse_mode: 'Markdown',
    }, { timeout: 10000 });
  } catch (err) {
    log('Telegram', `Failed to send notification: ${err.message}`);
  }
}

/**
 * Run a script as a child process with timeout.
 * Only one script runs at a time to save memory.
 */
function runScript(scriptPath, name) {
  return new Promise((resolve, reject) => {
    const timeout = 120000; // 2 minutes max per script
    log(name, `Starting...`);

    const child = spawn('node', [scriptPath], {
      cwd: path.dirname(scriptPath),
      env: { ...process.env, HEADLESS: 'true' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';

    child.stdout.on('data', (data) => {
      stdout += data.toString();
      process.stdout.write(`[${name}] ${data}`);
    });

    child.stderr.on('data', (data) => {
      stderr += data.toString();
      process.stderr.write(`[${name}] ${data}`);
    });

    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      reject(new Error(`${name} timed out after ${timeout / 1000}s`));
    }, timeout);

    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) {
        log(name, `✅ Completed successfully.`);
        resolve(stdout);
      } else {
        log(name, `❌ Exited with code ${code}`);
        reject(new Error(`${name} exited with code ${code}\n${stderr}`));
      }
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

// ─── Job Runners ──────────────────────────────────────────────────────────────

async function runAppdyn() {
  try {
    await runScript(path.resolve(__dirname, 'scripts/appdyn/index.js'), 'Appdyn');
  } catch (err) {
    log('Appdyn', `Error: ${err.message}`);
    await notifyTelegram(`⚠️ *Automation Error*\n\nScript: Appdyn\nError: ${err.message.substring(0, 200)}`);
  }
}

async function runOKD() {
  try {
    await runScript(path.resolve(__dirname, 'scripts/okd/index.js'), 'OKD');
  } catch (err) {
    log('OKD', `Error: ${err.message}`);
    await notifyTelegram(`⚠️ *Automation Error*\n\nScript: OKD\nError: ${err.message.substring(0, 200)}`);
  }
}

async function runOKDJTN() {
  try {
    await runScript(path.resolve(__dirname, 'scripts/okd-jtn/index.js'), 'OKD_JTN');
  } catch (err) {
    log('OKD_JTN', `Error: ${err.message}`);
    await notifyTelegram(`⚠️ *Automation Error*\n\nScript: OKD_JTN\nError: ${err.message.substring(0, 200)}`);
  }
}

// ─── Schedule Registration ────────────────────────────────────────────────────

log('Scheduler', '═══════════════════════════════════════════');
log('Scheduler', ' AgentIn Automation Scheduler Started');
log('Scheduler', '═══════════════════════════════════════════');
log('Scheduler', `Appdyn  schedule: ${SCHEDULES.appdyn}`);
log('Scheduler', `OKD     schedule: ${SCHEDULES.okd}`);
log('Scheduler', `OKD_JTN schedule: ${SCHEDULES.okdJtn}`);
log('Scheduler', 'HC_tools: manual trigger only (requires CAPTCHA)');
log('Scheduler', '═══════════════════════════════════════════');

cron.schedule(SCHEDULES.appdyn, runAppdyn, { timezone: 'Asia/Jakarta' });
cron.schedule(SCHEDULES.okd, runOKD, { timezone: 'Asia/Jakarta' });
cron.schedule(SCHEDULES.okdJtn, runOKDJTN, { timezone: 'Asia/Jakarta' });

// Keep process alive
process.on('SIGTERM', () => {
  log('Scheduler', 'Received SIGTERM, shutting down...');
  process.exit(0);
});

process.on('SIGINT', () => {
  log('Scheduler', 'Received SIGINT, shutting down...');
  process.exit(0);
});
