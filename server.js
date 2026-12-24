require('dotenv').config();
const express = require('express');
const mysql = require('mysql2/promise');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const cookieParser = require('cookie-parser');
const cors = require('cors');
const nodemailer = require('nodemailer');
const path = require('path');
const crypto = require('crypto');

const app = express();
const PORT = process.env.PORT || 4000;
const JWT_SECRET = process.env.JWT_SECRET || 'taskify_ceo_executive_super_secret_key_2026';
const APP_TIMEZONE = process.env.APP_TIMEZONE || 'Asia/Dubai'; // UAE Standard Time (GMT+04:00)
const APP_TZ_OFFSET = process.env.APP_TZ_OFFSET || '+04:00';

app.use(cors());
app.use(express.json({ limit: '5mb' }));
app.use(cookieParser());
app.use(express.static(path.join(__dirname, 'public')));

// Database Connection Pool (Pinned to UAE +04:00 so NOW() & CURDATE() match UAE time on any cloud VPS)
const pool = mysql.createPool({
  host: process.env.DB_HOST || 'localhost',
  port: Number(process.env.DB_PORT || 3306),
  user: process.env.DB_USERNAME || 'root',
  password: process.env.DB_PASSWORD || '',
  database: process.env.DB_DATABASE || 'taskify1',
  waitForConnections: true,
  connectionLimit: 15,
  queueLimit: 0,
  dateStrings: true,
  timezone: APP_TZ_OFFSET
});

pool.on('connection', (conn) => {
  conn.query(`SET time_zone = '${APP_TZ_OFFSET}'`, () => {});
});

// In-Memory Cron & Email Telemetry State
const cronState = {
  lastRunAt: null,
  recurringProcessed: 0,
  recurringMeetingsProcessed: 0,
  remindersSent: 0,
  meetingAlertsSent: 0,
  emailsDispatched: 0,
  whatsappDispatched: 0,
  recentLogs: [],
  sentMeetingAlertKeys: new Set()
};

// ==========================================
// MEETING GOVERNANCE STORAGE (Settings JSON)
// Stores Recurring Meeting Rules, Attendance, and Minutes of Meeting (MoM)
// ==========================================
async function getMeetingGovernanceStore() {
  try {
    const [rows] = await pool.query("SELECT value FROM settings WHERE variable = 'ceo_meeting_governance' LIMIT 1");
    if (rows.length && rows[0].value) {
      const parsed = JSON.parse(rows[0].value);
      return rememberGovernanceBase({
        recurringRules: Array.isArray(parsed.recurringRules) ? parsed.recurringRules : [],
        records: parsed.records && typeof parsed.records === 'object' ? parsed.records : {}
      });
    }
  } catch (e) {
    console.warn('Load meeting governance store warning:', e.message);
  }
  return rememberGovernanceBase({ recurringRules: [], records: {} });
}

// Every loaded store remembers what it looked like, so that saving writes only what the caller changed.
// Without this, a slow job (cron, Google sync) would overwrite a cancellation made while it was running.
const governanceBase = new WeakMap();
function rememberGovernanceBase(store) {
  governanceBase.set(store, JSON.stringify(store));
  return store;
}

// Applies the changes between base and mine to latest, field by field
function mergeGovernanceItem(base, mine, latest) {
  if (!base || !latest) return mine;
  const out = { ...latest };
  for (const key of new Set([...Object.keys(base), ...Object.keys(mine)])) {
    if (JSON.stringify(base[key]) === JSON.stringify(mine[key])) continue;
    if (key === 'excluded_dates') {
      const before = base[key] || [];
      const now = mine[key] || [];
      out[key] = [...new Set([...(latest[key] || []).filter(d => now.includes(d) || !before.includes(d)), ...now.filter(d => !before.includes(d))])];
    } else if (key in mine) {
      out[key] = mine[key];
    } else {
      delete out[key];
    }
  }
  return out;
}

function mergeGovernanceMaps(base, mine, latest) {
  const out = { ...latest };
  for (const key of new Set([...Object.keys(base), ...Object.keys(mine)])) {
    if (JSON.stringify(base[key]) === JSON.stringify(mine[key])) continue;
    if (!mine[key]) delete out[key];
    else if (!base[key] || latest[key]) out[key] = mergeGovernanceItem(base[key], mine[key], latest[key]);
    // else: someone deleted it meanwhile, so it stays deleted
  }
  return out;
}

let governanceSaveQueue = Promise.resolve();

function saveMeetingGovernanceStore(store) {
  const run = governanceSaveQueue.then(() => writeMeetingGovernanceStore(store));
  governanceSaveQueue = run.catch(() => {});
  return run;
}

async function writeMeetingGovernanceStore(store) {
  const [rows] = await pool.query("SELECT id, value FROM settings WHERE variable = 'ceo_meeting_governance' LIMIT 1");
  const baseStr = governanceBase.get(store);
  const mineStr = JSON.stringify(store);
  let jsonStr = mineStr;
  if (baseStr && rows[0]?.value && rows[0].value !== baseStr) {
    const [base, latest, mine] = [baseStr, rows[0].value, mineStr].map(v => JSON.parse(v));
    const byId = list => Object.fromEntries((list || []).map(r => [r.id, r]));
    jsonStr = JSON.stringify({
      recurringRules: Object.values(mergeGovernanceMaps(byId(base.recurringRules), byId(mine.recurringRules), byId(latest.recurringRules))),
      records: mergeGovernanceMaps(base.records, mine.records, latest.records || {})
    });
  }
  governanceBase.set(store, mineStr);
  if (rows.length) {
    await pool.query("UPDATE settings SET value = ?, updated_at = NOW() WHERE variable = 'ceo_meeting_governance'", [jsonStr]);
  } else {
    await pool.query("INSERT INTO settings (variable, value, created_at, updated_at) VALUES ('ceo_meeting_governance', ?, NOW(), NOW())", [jsonStr]);
  }
}

// ==========================================
// WORKSPACE 30-DAY DELETION HOLD STORAGE (Settings JSON)
// ==========================================
async function getPendingWorkspaceDeletions() {
  try {
    const [rows] = await pool.query("SELECT value FROM settings WHERE variable = 'ceo_workspace_deletions' LIMIT 1");
    if (rows.length && rows[0].value) {
      const parsed = JSON.parse(rows[0].value);
      return Array.isArray(parsed) ? parsed : [];
    }
  } catch (e) {
    console.warn('Load workspace deletions warning:', e.message);
  }
  return [];
}

async function savePendingWorkspaceDeletions(list) {
  const jsonStr = JSON.stringify(list || []);
  const [rows] = await pool.query("SELECT id FROM settings WHERE variable = 'ceo_workspace_deletions' LIMIT 1");
  if (rows.length) {
    await pool.query("UPDATE settings SET value = ?, updated_at = NOW() WHERE variable = 'ceo_workspace_deletions'", [jsonStr]);
  } else {
    await pool.query("INSERT INTO settings (variable, value, created_at, updated_at) VALUES ('ceo_workspace_deletions', ?, NOW(), NOW())", [jsonStr]);
  }
}

// ==========================================
// COMPANY HOLIDAY & WEEKLY OFF-DAY CALENDAR
// Stored in `settings` (variable = 'ceo_holiday_calendar')
// ==========================================
const DEFAULT_HOLIDAY_CALENDAR = {
  weekly_off_days: [0], // 0 = Sunday (default UAE off-day)
  pause_recurring_tasks: true,
  pause_task_reminders: true,
  pause_recurring_meetings: true,
  prevent_double_booking: false, // When true, blocks scheduling overlapping meetings for the same person
  meeting_buffer_minutes: 0, // Optional buffer (0, 10, 15 mins) between meetings
  holidays: [] // [{ id, date: 'YYYY-MM-DD', name: 'UAE National Day' }]
};

const WEEKDAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

async function getHolidayCalendarConfig() {
  try {
    const [rows] = await pool.query("SELECT value FROM settings WHERE variable = 'ceo_holiday_calendar' LIMIT 1");
    if (!rows.length || !rows[0].value) {
      return { ...DEFAULT_HOLIDAY_CALENDAR, holidays: [] };
    }
    const parsed = JSON.parse(rows[0].value);
    return {
      weekly_off_days: Array.isArray(parsed.weekly_off_days) ? parsed.weekly_off_days.map(Number).filter(d => d >= 0 && d <= 6) : [0],
      pause_recurring_tasks: parsed.pause_recurring_tasks !== false,
      pause_task_reminders: parsed.pause_task_reminders !== false,
      pause_recurring_meetings: parsed.pause_recurring_meetings !== false,
      prevent_double_booking: Boolean(parsed.prevent_double_booking),
      meeting_buffer_minutes: Math.max(0, Math.min(60, Number(parsed.meeting_buffer_minutes) || 0)),
      holidays: Array.isArray(parsed.holidays)
        ? parsed.holidays
            .filter(h => h && h.date && /^\d{4}-\d{2}-\d{2}$/.test(String(h.date)))
            .sort((a, b) => String(a.date).localeCompare(String(b.date)))
        : []
    };
  } catch {
    return { ...DEFAULT_HOLIDAY_CALENDAR, holidays: [] };
  }
}

async function saveHolidayCalendarConfig(cfg) {
  const clean = {
    weekly_off_days: [...new Set((Array.isArray(cfg.weekly_off_days) ? cfg.weekly_off_days : [0]).map(Number).filter(d => d >= 0 && d <= 6))],
    pause_recurring_tasks: cfg.pause_recurring_tasks !== false,
    pause_task_reminders: cfg.pause_task_reminders !== false,
    pause_recurring_meetings: cfg.pause_recurring_meetings !== false,
    prevent_double_booking: Boolean(cfg.prevent_double_booking),
    meeting_buffer_minutes: Math.max(0, Math.min(60, Number(cfg.meeting_buffer_minutes) || 0)),
    holidays: (Array.isArray(cfg.holidays) ? cfg.holidays : [])
      .filter(h => h && h.date && /^\d{4}-\d{2}-\d{2}$/.test(String(h.date)))
      .map(h => ({
        id: h.id || `h_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        date: String(h.date).substring(0, 10),
        name: String(h.name || 'Public Holiday').trim()
      }))
      .sort((a, b) => a.date.localeCompare(b.date))
  };
  const jsonStr = JSON.stringify(clean);
  const [rows] = await pool.query("SELECT id FROM settings WHERE variable = 'ceo_holiday_calendar' LIMIT 1");
  if (rows.length) {
    await pool.query("UPDATE settings SET value = ?, updated_at = NOW() WHERE variable = 'ceo_holiday_calendar'", [jsonStr]);
  } else {
    await pool.query("INSERT INTO settings (variable, value, created_at, updated_at) VALUES ('ceo_holiday_calendar', ?, NOW(), NOW())", [jsonStr]);
  }
  return clean;
}

function getOffDayInfo(dateStr, calCfg) {
  if (!dateStr || !calCfg) return { isOff: false };
  const d = String(dateStr).substring(0, 10);
  const holiday = (calCfg.holidays || []).find(h => h.date === d);
  if (holiday) {
    return { isOff: true, type: 'holiday', label: holiday.name };
  }
  const dow = new Date(d + 'T12:00:00Z').getUTCDay();
  if ((calCfg.weekly_off_days || []).includes(dow)) {
    return { isOff: true, type: 'weekend', label: `${WEEKDAY_NAMES[dow]} (Weekly Off)` };
  }
  return { isOff: false };
}

function advanceToWorkingDay(dateStr, calCfg) {
  if (!calCfg) return dateStr;
  let cur = String(dateStr).substring(0, 10);
  for (let i = 0; i < 31; i++) {
    if (!getOffDayInfo(cur, calCfg).isOff) return cur;
    cur = addDaysToDateStr(cur, 1);
  }
  return cur;
}

// ==========================================
// OPENWA WHATSAPP NOTIFICATION ENGINE
// Stored in `settings` (variable = 'ceo_openwa_settings')
// ==========================================
const DEFAULT_OPENWA_EVENTS = {
  task_assigned: true,
  task_recurring: false,
  task_reminder: true,
  project_assigned: true,
  meeting_scheduled: true,
  meeting_reminder: true,
  meeting_mom: false,
  mentions_broadcast: true
};

function resolveOpenWaEventKey(type, action) {
  const t = String(type || '').toLowerCase();
  const a = String(action || '').toLowerCase();
  if (a === 'recurring_assigned') return 'task_recurring';
  if (a === 'reminder') return 'task_reminder';
  if (a === 'mentioned' || a === 'executive_notice') return 'mentions_broadcast';
  if (a === 'mom_published') return 'meeting_mom';
  if (a === 'day_before_reminder' || a === 'starting_soon') return 'meeting_reminder';
  if (t === 'meeting') return 'meeting_scheduled';
  if (t === 'project') return 'project_assigned';
  return 'task_assigned';
}

function normalizeOpenWaEvents(rawEvents) {
  const src = (rawEvents && typeof rawEvents === 'object') ? rawEvents : {};
  const out = {};
  for (const [k, defVal] of Object.entries(DEFAULT_OPENWA_EVENTS)) {
    out[k] = src[k] !== undefined ? Boolean(src[k]) : defVal;
  }
  return out;
}

async function getOpenWaSettings() {
  const defaults = {
    enabled: false,
    base_url: 'https://wa.docman.ae',
    session_id: '',
    api_key: '',
    default_country_code: '971',
    events: { ...DEFAULT_OPENWA_EVENTS }
  };
  try {
    const [rows] = await pool.query("SELECT value FROM settings WHERE variable = 'ceo_openwa_settings' LIMIT 1");
    if (!rows.length || !rows[0].value) return defaults;
    const parsed = JSON.parse(rows[0].value);
    return {
      enabled: Boolean(parsed.enabled),
      base_url: String(parsed.base_url || 'https://wa.docman.ae').trim(),
      session_id: String(parsed.session_id || '').trim(),
      api_key: String(parsed.api_key || '').trim(),
      default_country_code: String(parsed.default_country_code || '971').replace(/\D/g, '') || '971',
      events: normalizeOpenWaEvents(parsed.events)
    };
  } catch {
    return defaults;
  }
}

async function saveOpenWaSettings(input) {
  const current = await getOpenWaSettings();
  const incomingKey = input.api_key !== undefined ? String(input.api_key).trim() : '';
  const finalApiKey = (!incomingKey || incomingKey.startsWith('••••')) ? current.api_key : incomingKey;
  const clean = {
    enabled: Boolean(input.enabled),
    base_url: String(input.base_url || 'https://wa.docman.ae').trim(),
    session_id: String(input.session_id || '').trim(),
    api_key: finalApiKey,
    default_country_code: String(input.default_country_code || '971').replace(/\D/g, '') || '971',
    events: normalizeOpenWaEvents(input.events !== undefined ? input.events : current.events)
  };
  const jsonStr = JSON.stringify(clean);
  const [rows] = await pool.query("SELECT id FROM settings WHERE variable = 'ceo_openwa_settings' LIMIT 1");
  if (rows.length) {
    await pool.query("UPDATE settings SET value = ?, updated_at = NOW() WHERE variable = 'ceo_openwa_settings'", [jsonStr]);
  } else {
    await pool.query("INSERT INTO settings (variable, value, created_at, updated_at) VALUES ('ceo_openwa_settings', ?, NOW(), NOW())", [jsonStr]);
  }
  return clean;
}

function formatWhatsAppChatId(phone, defaultCountryCode = '971') {
  if (!phone) return null;
  const raw = String(phone).trim();
  if (!raw) return null;
  if (raw.includes('@c.us') || raw.includes('@g.us')) return raw;
  let digits = raw.replace(/\D/g, '');
  if (!digits || digits.length < 7) return null;
  const cc = String(defaultCountryCode || '971').replace(/\D/g, '');
  if (digits.startsWith('00')) {
    digits = digits.slice(2);
  } else if (digits.startsWith('0') && cc) {
    digits = cc + digits.slice(1);
  } else if (cc === '971' && digits.length === 9 && digits.startsWith('5')) {
    digits = '971' + digits;
  }
  return `${digits}@c.us`;
}

function resolveOpenWaSendTextUrl(baseUrl, sessionId) {
  let cleanBase = String(baseUrl || 'https://wa.docman.ae').trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(cleanBase)) cleanBase = `https://${cleanBase}`;
  if (cleanBase.includes('/messages/send-text')) {
    return cleanBase.replace(/\{sessionId\}/gi, encodeURIComponent(sessionId || ''));
  }
  return `${cleanBase}/api/sessions/${encodeURIComponent(sessionId)}/messages/send-text`;
}

function stripHtmlForWhatsApp(htmlStr) {
  return String(htmlStr || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<\/div>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

async function sendOpenWaText({ phone, text, idempotencyKey = null, cfgOverride = null }) {
  const cfg = cfgOverride || await getOpenWaSettings();
  if (!cfg.base_url || !cfg.session_id || !cfg.api_key) {
    return { ok: false, error: 'OpenWA Endpoint URL, Session ID, and API Key are required.' };
  }
  const chatId = formatWhatsAppChatId(phone, cfg.default_country_code);
  if (!chatId) {
    return { ok: false, error: `Invalid or missing phone number (${phone || 'empty'})` };
  }

  const endpoint = resolveOpenWaSendTextUrl(cfg.base_url, cfg.session_id);
  const headers = {
    'accept': '*/*',
    'Content-Type': 'application/json',
    'X-API-Key': cfg.api_key
  };
  if (idempotencyKey) {
    headers['Idempotency-Key'] = String(idempotencyKey).slice(0, 200);
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 12000);
  try {
    const resp = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({ chatId, text: String(text || '') }),
      signal: controller.signal
    });
    const rawText = await resp.text();
    let data = {};
    try { data = JSON.parse(rawText); } catch { data = { raw: rawText }; }
    if (resp.ok) {
      return { ok: true, status: resp.status, chatId, messageId: data.messageId || null, data };
    }
    const errMsg = data.message || data.error || `HTTP ${resp.status}`;
    return { ok: false, status: resp.status, chatId, error: Array.isArray(errMsg) ? errMsg.join(', ') : String(errMsg) };
  } catch (err) {
    return { ok: false, chatId, error: err.name === 'AbortError' ? 'OpenWA request timed out (12s)' : err.message };
  } finally {
    clearTimeout(timeoutId);
  }
}

// ==========================================
// GOOGLE CALENDAR API & ICS CALENDAR ENGINE
// Stored in `settings` (variable = 'ceo_google_calendar_settings')
// ==========================================
async function getGoogleCalendarSettings() {
  const defaults = {
    enabled: false,
    client_id: '',
    client_secret: '',
    calendar_id: 'primary',
    access_token: '',
    refresh_token: '',
    token_expiry: 0,
    connected_email: '',
    sync_meetings: true,
    sync_breaks: true,
    sync_tasks: false,
    show_external_events: true,
    remind_external_events: true,
    remind_external_guests: false,
    feed_secret: ''
  };
  try {
    const [rows] = await pool.query("SELECT value FROM settings WHERE variable = 'ceo_google_calendar_settings' LIMIT 1");
    if (!rows.length || !rows[0].value) return defaults;
    const parsed = JSON.parse(rows[0].value);
    return {
      ...defaults,
      ...parsed,
      enabled: Boolean(parsed.enabled),
      sync_meetings: parsed.sync_meetings !== false,
      sync_breaks: parsed.sync_breaks !== false,
      sync_tasks: Boolean(parsed.sync_tasks),
      show_external_events: parsed.show_external_events !== false,
      remind_external_events: parsed.remind_external_events !== false,
      remind_external_guests: Boolean(parsed.remind_external_guests),
      calendar_id: String(parsed.calendar_id || 'primary').trim() || 'primary'
    };
  } catch {
    return defaults;
  }
}

async function saveGoogleCalendarSettings(input) {
  const current = await getGoogleCalendarSettings();
  const incomingSecret = input.client_secret !== undefined ? String(input.client_secret).trim() : '';
  const finalClientSecret = (!incomingSecret || incomingSecret.startsWith('••••')) ? current.client_secret : incomingSecret;
  const clean = {
    enabled: input.enabled !== undefined ? Boolean(input.enabled) : current.enabled,
    client_id: input.client_id !== undefined ? String(input.client_id).trim() : current.client_id,
    client_secret: finalClientSecret,
    calendar_id: input.calendar_id !== undefined ? (String(input.calendar_id).trim() || 'primary') : current.calendar_id,
    access_token: input.access_token !== undefined ? String(input.access_token) : current.access_token,
    refresh_token: input.refresh_token !== undefined ? String(input.refresh_token) : current.refresh_token,
    token_expiry: input.token_expiry !== undefined ? Number(input.token_expiry) : current.token_expiry,
    connected_email: input.connected_email !== undefined ? String(input.connected_email) : current.connected_email,
    sync_meetings: input.sync_meetings !== undefined ? Boolean(input.sync_meetings) : current.sync_meetings,
    sync_breaks: input.sync_breaks !== undefined ? Boolean(input.sync_breaks) : current.sync_breaks,
    sync_tasks: input.sync_tasks !== undefined ? Boolean(input.sync_tasks) : current.sync_tasks,
    show_external_events: input.show_external_events !== undefined ? Boolean(input.show_external_events) : current.show_external_events,
    remind_external_events: input.remind_external_events !== undefined ? Boolean(input.remind_external_events) : current.remind_external_events,
    remind_external_guests: input.remind_external_guests !== undefined ? Boolean(input.remind_external_guests) : current.remind_external_guests,
    feed_secret: current.feed_secret || crypto.randomBytes(16).toString('hex')
  };
  const jsonStr = JSON.stringify(clean);
  const [rows] = await pool.query("SELECT id FROM settings WHERE variable = 'ceo_google_calendar_settings' LIMIT 1");
  if (rows.length) {
    await pool.query("UPDATE settings SET value = ?, updated_at = NOW() WHERE variable = 'ceo_google_calendar_settings'", [jsonStr]);
  } else {
    await pool.query("INSERT INTO settings (variable, value, created_at, updated_at) VALUES ('ceo_google_calendar_settings', ?, NOW(), NOW())", [jsonStr]);
  }
  return clean;
}

async function getValidGoogleAccessToken(cfgOverride = null) {
  const cfg = cfgOverride || await getGoogleCalendarSettings();
  if (!cfg.client_id || !cfg.client_secret || !cfg.refresh_token) return null;
  if (cfg.access_token && cfg.token_expiry && Date.now() < cfg.token_expiry - 60000) {
    return cfg.access_token;
  }
  try {
    const resp = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: cfg.client_id,
        client_secret: cfg.client_secret,
        refresh_token: cfg.refresh_token,
        grant_type: 'refresh_token'
      })
    });
    const data = await resp.json();
    if (!resp.ok || !data.access_token) {
      addCronLog('GCAL_ERR', `Token refresh failed: ${data.error_description || data.error || resp.status}`);
      return null;
    }
    const expiry = Date.now() + (Number(data.expires_in || 3500) * 1000);
    await saveGoogleCalendarSettings({ access_token: data.access_token, token_expiry: expiry });
    return data.access_token;
  } catch (err) {
    addCronLog('GCAL_ERR', `Token refresh error: ${err.message}`);
    return null;
  }
}

function formatMeetingModeTemplate(mode = 'on_location', detail = '') {
  const m = ['on_location', 'online', 'on_call'].includes(mode) ? mode : 'on_location';
  const d = String(detail || '').trim();
  const safeD = d.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

  if (m === 'online') {
    const isUrl = /^https?:\/\//i.test(d);
    return {
      mode: 'online',
      icon: '💻',
      label: 'Online Video Meeting',
      shortLabel: 'Online',
      detail: d,
      locationStr: d || 'Online Video Meeting',
      plainTextLine: d ? `💻 Mode: Online Video Meeting • Join Link: ${d}` : `💻 Mode: Online Video Meeting`,
      emailBoxBg: '#eff6ff',
      emailBorderColor: '#2563eb',
      emailModeHtml: `
        <p style="margin: 0 0 6px 0;"><strong>Meeting Mode:</strong> 💻 Online Video Meeting</p>
        ${d ? (isUrl
          ? `<p style="margin: 8px 0 6px 0;"><a href="${safeD}" target="_blank" style="display:inline-block;background:#2563eb;color:#ffffff;padding:8px 16px;border-radius:6px;text-decoration:none;font-weight:700;font-size:13px;">🔗 Join Online Meeting</a></p><p style="margin: 0 0 6px 0;font-size:12px;color:#475569;">Link: <a href="${safeD}" target="_blank" style="color:#2563eb;">${safeD}</a></p>`
          : `<p style="margin: 0 0 6px 0;"><strong>Meeting Link / ID:</strong> ${safeD}</p>`) : ''}
      `
    };
  }

  if (m === 'on_call') {
    const telHref = d.replace(/[^\d+]/g, '');
    return {
      mode: 'on_call',
      icon: '📞',
      label: 'On-Call (Phone / Audio)',
      shortLabel: 'On-Call',
      detail: d,
      locationStr: d ? `On-Call: ${d}` : 'On-Call (Phone / Audio)',
      plainTextLine: d ? `📞 Mode: On-Call • Contact / Bridge: ${d}` : `📞 Mode: On-Call (Phone / Audio)`,
      emailBoxBg: '#faf5ff',
      emailBorderColor: '#7c3aed',
      emailModeHtml: `
        <p style="margin: 0 0 6px 0;"><strong>Meeting Mode:</strong> 📞 On-Call (Phone / Audio)</p>
        ${d ? `<p style="margin: 0 0 6px 0;"><strong>Call Number / Details:</strong> ${telHref.length >= 7 ? `<a href="tel:${telHref}" style="color:#7c3aed;font-weight:700;text-decoration:none;">${safeD}</a>` : safeD}</p>` : ''}
      `
    };
  }

  // Default: on_location
  const isMapUrl = /^https?:\/\//i.test(d);
  return {
    mode: 'on_location',
    icon: '📍',
    label: 'On-Location (In-Person)',
    shortLabel: 'On-Location',
    detail: d,
    locationStr: d || 'In-Person (On-Location)',
    plainTextLine: d ? `📍 Mode: On-Location (In-Person) • Venue: ${d}` : `📍 Mode: On-Location (In-Person)`,
    emailBoxBg: '#f0fdf4',
    emailBorderColor: '#10b981',
    emailModeHtml: `
      <p style="margin: 0 0 6px 0;"><strong>Meeting Mode:</strong> 📍 On-Location (In-Person)</p>
      ${d ? `<p style="margin: 0 0 6px 0;"><strong>Venue / Location:</strong> ${isMapUrl ? `<a href="${safeD}" target="_blank" style="color:#059669;font-weight:700;">Open Location Map ↗</a>` : safeD}</p>` : ''}
    `
  };
}

function normalizeWeekdays(raw) {
  if (!Array.isArray(raw)) return [];
  const clean = [...new Set(raw.map(Number).filter(n => Number.isInteger(n) && n >= 0 && n <= 6))];
  clean.sort((a, b) => a - b);
  return clean;
}

function stepRecurringUtcDate(dt, frequency, intervalCount = 1, intervalUnit = null, weekdays = null) {
  const freq = String(frequency || 'weekly').toLowerCase();
  if (freq === 'weekdays') {
    const days = normalizeWeekdays(weekdays);
    if (days.length > 0) {
      for (let i = 0; i < 8; i++) {
        dt.setUTCDate(dt.getUTCDate() + 1);
        if (days.includes(dt.getUTCDay())) return;
      }
    }
    dt.setUTCDate(dt.getUTCDate() + 7);
    return;
  }
  const count = Math.max(1, Math.min(365, Number(intervalCount) || 1));
  const unit = String(intervalUnit || '').toLowerCase();
  if (freq === 'custom') {
    if (unit === 'days' || unit === 'day') dt.setUTCDate(dt.getUTCDate() + count);
    else if (unit === 'months' || unit === 'month') dt.setUTCMonth(dt.getUTCMonth() + count);
    else dt.setUTCDate(dt.getUTCDate() + count * 7); // weeks default
    return;
  }
  if (freq === 'daily') dt.setUTCDate(dt.getUTCDate() + 1);
  else if (freq === 'weekly') dt.setUTCDate(dt.getUTCDate() + 7);
  else if (freq === 'biweekly') dt.setUTCDate(dt.getUTCDate() + 14);
  else if (freq === 'monthly') dt.setUTCMonth(dt.getUTCMonth() + 1);
  else if (freq === 'yearly') dt.setUTCFullYear(dt.getUTCFullYear() + 1);
  else dt.setUTCDate(dt.getUTCDate() + 7);
}

function formatRecurringLabel(frequency, intervalCount = 1, intervalUnit = 'weeks', weekdays = null) {
  const freq = String(frequency || '').toLowerCase();
  if (freq === 'weekdays') {
    const names = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const days = normalizeWeekdays(weekdays);
    return days.length ? `Every ${days.map(d => names[d]).join(', ')}` : 'Weekly';
  }
  if (freq === 'custom') {
    const n = Math.max(1, Number(intervalCount) || 1);
    const u = String(intervalUnit || 'weeks').toLowerCase();
    const uLabel = n === 1 ? u.replace(/s$/, '') : (u.endsWith('s') ? u : `${u}s`);
    return `Every ${n} ${uLabel}`;
  }
  return freq || 'weekly';
}

function buildGoogleCalendarRRule(frequency, calCfg = null, intervalCount = 1, intervalUnit = null, weekdays = null) {
  const freq = String(frequency || '').toLowerCase();
  if (!freq || freq === 'none') return null;
  if (freq === 'weekdays') {
    const dayCodes = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];
    const days = normalizeWeekdays(weekdays);
    if (days.length > 0) {
      return [`RRULE:FREQ=WEEKLY;BYDAY=${days.map(d => dayCodes[d]).join(',')}`];
    }
    return ['RRULE:FREQ=WEEKLY'];
  }
  if (freq === 'custom') {
    const n = Math.max(1, Math.min(365, Number(intervalCount) || 1));
    const u = String(intervalUnit || 'weeks').toLowerCase();
    if (u === 'days' || u === 'day') return [`RRULE:FREQ=DAILY;INTERVAL=${n}`];
    if (u === 'months' || u === 'month') return [`RRULE:FREQ=MONTHLY;INTERVAL=${n}`];
    return [`RRULE:FREQ=WEEKLY;INTERVAL=${n}`];
  }
  if (freq === 'daily') {
    if (calCfg && calCfg.pause_recurring_meetings && Array.isArray(calCfg.weekly_off_days) && calCfg.weekly_off_days.length) {
      const dayCodes = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];
      const offSet = new Set(calCfg.weekly_off_days.map(Number));
      const workDays = dayCodes.filter((_, idx) => !offSet.has(idx));
      if (workDays.length > 0 && workDays.length < 7) {
        return [`RRULE:FREQ=WEEKLY;BYDAY=${workDays.join(',')}`];
      }
    }
    return ['RRULE:FREQ=DAILY'];
  }
  if (freq === 'weekly') return ['RRULE:FREQ=WEEKLY'];
  if (freq === 'biweekly') return ['RRULE:FREQ=WEEKLY;INTERVAL=2'];
  if (freq === 'monthly') return ['RRULE:FREQ=MONTHLY'];
  if (freq === 'yearly') return ['RRULE:FREQ=YEARLY'];
  return null;
}

async function syncMeetingToGoogleCalendar({ meetingId, title, date, startTime, endTime, description = '', location = '', attendeeEmails = [], existingEventId = null, recurrence = null }) {
  try {
    const cfg = await getGoogleCalendarSettings();
    if (!cfg.enabled || !cfg.sync_meetings || !cfg.refresh_token) return null;
    const token = await getValidGoogleAccessToken(cfg);
    if (!token) return null;

    const calId = encodeURIComponent(cfg.calendar_id || 'primary');
    const st = String(startTime || '10:00').substring(0, 5);
    const en = String(endTime || '11:00').substring(0, 5);
    const body = {
      status: 'confirmed',
      summary: title,
      description: description || `Scheduled via Task Manager (Meeting #${meetingId})`,
      start: { dateTime: `${date}T${st}:00+04:00`, timeZone: APP_TIMEZONE },
      end: { dateTime: `${date}T${en}:00+04:00`, timeZone: APP_TIMEZONE },
      attendees: [...new Set((attendeeEmails || []).filter(e => e && String(e).includes('@')).map(e => String(e).trim()))].map(email => ({ email })),
      reminders: { useDefault: false, overrides: [{ method: 'popup', minutes: 30 }, { method: 'email', minutes: 60 }] }
    };
    if (location && String(location).trim()) {
      body.location = String(location).trim();
    }
    if (Array.isArray(recurrence) && recurrence.length > 0) {
      body.recurrence = recurrence;
    }

    const doRequest = async (evId) => {
      const url = evId
        ? `https://www.googleapis.com/calendar/v3/calendars/${calId}/events/${encodeURIComponent(evId)}?sendUpdates=all`
        : `https://www.googleapis.com/calendar/v3/calendars/${calId}/events?sendUpdates=all`;
      const method = evId ? 'PATCH' : 'POST';
      const resp = await fetch(url, {
        method,
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
      const data = await resp.json();
      return { resp, data };
    };

    let { resp, data } = await doRequest(existingEventId);
    // If existing Google Calendar event was manually deleted (404/410), recreate it cleanly
    if (existingEventId && (resp.status === 404 || resp.status === 410)) {
      ({ resp, data } = await doRequest(null));
    }

    if (!resp.ok) {
      addCronLog('GCAL_ERR', `Failed to sync meeting #${meetingId}: ${data.error?.message || resp.status}`);
      return null;
    }
    addCronLog('GCAL', `${existingEventId ? 'Updated' : 'Created'} Google Calendar ${body.recurrence ? 'recurring ' : ''}event for "${title}" (${date})`);
    return { eventId: data.id, htmlLink: data.htmlLink || null };
  } catch (err) {
    addCronLog('GCAL_ERR', `Google Calendar sync error: ${err.message}`);
    return null;
  }
}

// Returns 'off' (Google not connected), 'removed' or 'failed'
async function deleteGoogleCalendarEvent(eventId) {
  if (!eventId) return 'off';
  try {
    const cfg = await getGoogleCalendarSettings();
    if (!cfg.enabled || !cfg.refresh_token) return 'off';
    const token = await getValidGoogleAccessToken(cfg);
    if (!token) return 'failed'; // already logged
    const calId = encodeURIComponent(cfg.calendar_id || 'primary');
    const resp = await fetch(`https://www.googleapis.com/calendar/v3/calendars/${calId}/events/${encodeURIComponent(eventId)}?sendUpdates=all`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(15000)
    });
    externalGcalCache.clear();
    if (resp.ok || resp.status === 404 || resp.status === 410) return 'removed'; // 404/410: it was already gone
    const data = await resp.json().catch(() => ({}));
    addCronLog('GCAL_ERR', `Could not remove a Google Calendar event: ${data.error?.message || resp.status}`);
    return 'failed';
  } catch (err) {
    addCronLog('GCAL_ERR', `Could not remove a Google Calendar event: ${err.message}`);
    return 'failed';
  }
}

// ---- Single dates of a repeating meeting ----
// A series is ONE recurring event in Google (rule.google_event_id). Cancelling or changing one date removes only that
// date from the series; a changed date then gets its own event and remembers its series date in google_detached_from.

// Removes one date from the recurring Google event. Same return values as deleteGoogleCalendarEvent.
async function removeGoogleSeriesDate(seriesEventId, dateStr) {
  try {
    const cfg = await getGoogleCalendarSettings();
    if (!cfg.enabled || !cfg.refresh_token) return 'off';
    const token = await getValidGoogleAccessToken(cfg);
    if (!token) return 'failed';
    const calId = encodeURIComponent(cfg.calendar_id || 'primary');
    const params = new URLSearchParams({
      timeMin: `${dateStr}T00:00:00+04:00`,
      timeMax: `${addDaysToDateStr(dateStr, 1)}T00:00:00+04:00`
    });
    const resp = await fetch(
      `https://www.googleapis.com/calendar/v3/calendars/${calId}/events/${encodeURIComponent(seriesEventId)}/instances?${params}`,
      { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15000) }
    );
    if (resp.status === 404 || resp.status === 410) return 'removed';
    const data = await resp.json();
    if (!resp.ok) {
      addCronLog('GCAL_ERR', `Could not find ${dateStr} in the Google Calendar series: ${data.error?.message || resp.status}`);
      return 'failed';
    }
    const instance = (data.items || []).find(ev => ev.status !== 'cancelled' &&
      toUaeDateTimeParts(ev.originalStartTime?.dateTime || ev.originalStartTime?.date)?.date === dateStr);
    return instance ? deleteGoogleCalendarEvent(instance.id) : 'removed';
  } catch (err) {
    addCronLog('GCAL_ERR', `Could not remove ${dateStr} from the Google Calendar series: ${err.message}`);
    return 'failed';
  }
}

// The meeting's own Google event, or null when it is only a date inside the series event
function getOwnGoogleEventId(rec, rule) {
  return rec?.google_event_id && rec.google_event_id !== rule?.google_event_id ? rec.google_event_id : null;
}

function isDetachedOccurrence(rec) {
  return Boolean(rec?.google_detached_from) || Number(rec?.postponed_count) > 0;
}

// Takes one meeting off Google Calendar: its own event and, for a repeating meeting, that date of the series
async function removeMeetingFromGoogle({ ownEventId, seriesEventId, dateStr, detached }) {
  const results = [];
  if (ownEventId) results.push(await deleteGoogleCalendarEvent(ownEventId));
  if (seriesEventId && !detached) results.push(await removeGoogleSeriesDate(seriesEventId, dateStr));
  return results.includes('failed') ? 'failed' : (results.includes('removed') ? 'removed' : 'off');
}

// RRULE plus an EXDATE for every cancelled, deleted or moved date, so that syncing the series doesn't bring them back
function buildGoogleSeriesRecurrence(rule, records, calCfg, fromDate) {
  const rrule = buildGoogleCalendarRRule(rule.frequency, calCfg, rule.interval_count, rule.interval_unit, rule.weekdays);
  if (!rrule) return null;
  const dates = new Set((rule.excluded_dates || []).map(d => String(d).substring(0, 10)));
  Object.values(records || {}).forEach(rec => {
    if (!rec || rec.recurring_rule_id !== rule.id || !isDetachedOccurrence(rec)) return;
    dates.add(rec.google_detached_from || String(rec.postponed_history?.[0]?.from_date_time || '').substring(0, 10));
  });
  const time = String(rule.start_time || '10:00').substring(0, 5).replace(':', '') + '00';
  const exdates = [...dates].filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d) && d >= fromDate).sort()
    .map(d => `${d.replace(/-/g, '')}T${time}`);
  return exdates.length ? [...rrule, `EXDATE;TZID=${APP_TIMEZONE}:${exdates.join(',')}`] : rrule;
}

const externalGcalCache = new Map(); // key: `${start}__${end}` -> { fetchedAt, events }

function toUaeDateTimeParts(isoStr) {
  if (!isoStr) return null;
  // All-day event (YYYY-MM-DD)
  if (/^\d{4}-\d{2}-\d{2}$/.test(String(isoStr))) {
    return { date: String(isoStr), time: '09:00', isAllDay: true };
  }
  const d = new Date(isoStr);
  if (isNaN(d.getTime())) return null;
  // Shift to UAE (UTC+4)
  const uae = new Date(d.getTime() + 4 * 60 * 60 * 1000);
  const date = `${uae.getUTCFullYear()}-${String(uae.getUTCMonth() + 1).padStart(2, '0')}-${String(uae.getUTCDate()).padStart(2, '0')}`;
  const time = `${String(uae.getUTCHours()).padStart(2, '0')}:${String(uae.getUTCMinutes()).padStart(2, '0')}`;
  return { date, time, isAllDay: false };
}

async function fetchExternalGoogleCalendarEvents(rangeStart, rangeEnd, forceRefresh = false) {
  try {
    const cfg = await getGoogleCalendarSettings();
    if (!cfg.enabled || !cfg.refresh_token || !cfg.show_external_events) return [];
    const cacheKey = `${cfg.calendar_id || 'primary'}__${rangeStart}__${rangeEnd}`;
    const cached = externalGcalCache.get(cacheKey);
    if (!forceRefresh && cached && (Date.now() - cached.fetchedAt) < 2 * 60 * 1000) {
      return cached.events;
    }

    const token = await getValidGoogleAccessToken(cfg);
    if (!token) return [];

    const calId = encodeURIComponent(cfg.calendar_id || 'primary');
    const timeMin = encodeURIComponent(`${rangeStart}T00:00:00+04:00`);
    const timeMax = encodeURIComponent(`${rangeEnd}T23:59:59+04:00`);
    const resp = await fetch(
      `https://www.googleapis.com/calendar/v3/calendars/${calId}/events?timeMin=${timeMin}&timeMax=${timeMax}&singleEvents=true&orderBy=startTime&maxResults=2500`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    if (!resp.ok) return [];
    const data = await resp.json();
    const items = Array.isArray(data.items) ? data.items : [];

    // Deduplicate against events created by Task Manager
    const govStore = await getMeetingGovernanceStore();
    const knownEventIds = new Set();
    Object.values(govStore.records || {}).forEach(r => { if (r && r.google_event_id) knownEventIds.add(r.google_event_id); });
    (govStore.recurringRules || []).forEach(r => { if (r && r.google_event_id) knownEventIds.add(r.google_event_id); });

    const [tmMeetings] = await pool.query(
      'SELECT title, DATE(start_date_time) AS dt FROM meetings WHERE DATE(start_date_time) BETWEEN ? AND ?',
      [rangeStart, rangeEnd]
    );
    const knownTitleDates = new Set(tmMeetings.map(m => `${String(m.dt).substring(0, 10)}__${String(m.title || '').trim().toLowerCase()}`));

    const externalEvents = [];
    for (const ev of items) {
      if (!ev || !ev.id || ev.status === 'cancelled') continue;
      if (knownEventIds.has(ev.id) || (ev.recurringEventId && knownEventIds.has(ev.recurringEventId))) continue;
      if (String(ev.description || '').includes('via Task Manager') || String(ev.description || '').includes('synced from Task Manager')) continue;

      const startParts = toUaeDateTimeParts(ev.start?.dateTime || ev.start?.date);
      const endParts = toUaeDateTimeParts(ev.end?.dateTime || ev.end?.date);
      if (!startParts) continue;
      const evTitle = String(ev.summary || 'External Booked Appointment').trim();
      if (knownTitleDates.has(`${startParts.date}__${evTitle.toLowerCase()}`)) continue;

      const endTime = (endParts && !startParts.isAllDay) ? endParts.time : '10:00';
      const meetLink = ev.hangoutLink || (ev.conferenceData?.entryPoints || []).find(ep => ep.entryPointType === 'video')?.uri || '';
      const attendees = Array.isArray(ev.attendees)
        ? ev.attendees.filter(a => a && a.email && !a.resource).map(a => ({
            email: String(a.email).trim().toLowerCase(),
            name: String(a.displayName || a.email).trim(),
            responseStatus: a.responseStatus || 'needsAction'
          }))
        : [];

      externalEvents.push({
        id: `gcal_${ev.id}`,
        google_event_id: ev.id,
        is_external_gcal: true,
        title: evTitle,
        date: startParts.date,
        start_time: startParts.time,
        end_time: endTime > startParts.time ? endTime : startParts.time,
        is_all_day: startParts.isAllDay,
        start_date_time: `${startParts.date} ${startParts.time}:00`,
        end_date_time: `${startParts.date} ${endTime > startParts.time ? endTime : startParts.time}:00`,
        location: String(ev.location || meetLink || '').trim(),
        meet_link: String(meetLink || '').trim(),
        description: String(ev.description || '').trim().slice(0, 500),
        html_link: String(ev.htmlLink || '').trim(),
        organizer_email: String(ev.organizer?.email || '').trim().toLowerCase(),
        connected_email: String(cfg.connected_email || '').trim().toLowerCase(),
        attendees,
        attendee_emails: attendees.map(a => a.email)
      });
    }

    externalGcalCache.set(cacheKey, { fetchedAt: Date.now(), events: externalEvents });
    return externalEvents;
  } catch (err) {
    console.warn('External Google Calendar fetch warning:', err.message);
    return [];
  }
}

async function getExternalReminderLog() {
  try {
    const [rows] = await pool.query("SELECT value FROM settings WHERE variable = 'ceo_gcal_ext_reminders' LIMIT 1");
    if (!rows.length || !rows[0].value) return {};
    const parsed = JSON.parse(rows[0].value);
    return (parsed && typeof parsed === 'object') ? parsed : {};
  } catch {
    return {};
  }
}

async function saveExternalReminderLog(logObj) {
  // Prune entries older than 30 days
  const cutoff = Date.now() - 30 * 86400000;
  const pruned = {};
  Object.entries(logObj || {}).forEach(([k, ts]) => {
    if (Number(ts) >= cutoff) pruned[k] = ts;
  });
  const jsonStr = JSON.stringify(pruned);
  const [rows] = await pool.query("SELECT id FROM settings WHERE variable = 'ceo_gcal_ext_reminders' LIMIT 1");
  if (rows.length) {
    await pool.query("UPDATE settings SET value = ?, updated_at = NOW() WHERE variable = 'ceo_gcal_ext_reminders'", [jsonStr]);
  } else {
    await pool.query("INSERT INTO settings (variable, value, created_at, updated_at) VALUES ('ceo_gcal_ext_reminders', ?, NOW(), NOW())", [jsonStr]);
  }
}

async function queryGoogleFreeBusy(dateStr, emails = []) {
  try {
    const cfg = await getGoogleCalendarSettings();
    if (!cfg.enabled || !cfg.refresh_token) return {};
    const token = await getValidGoogleAccessToken(cfg);
    if (!token) return {};
    const items = [...new Set([cfg.calendar_id || 'primary', ...(emails || []).filter(e => e && e.includes('@'))])].map(id => ({ id }));
    const resp = await fetch('https://www.googleapis.com/calendar/v3/freeBusy', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        timeMin: `${dateStr}T00:00:00+04:00`,
        timeMax: `${dateStr}T23:59:59+04:00`,
        timeZone: APP_TIMEZONE,
        items
      })
    });
    const data = await resp.json();
    if (!resp.ok || !data.calendars) return {};
    const out = {};
    for (const [calKey, info] of Object.entries(data.calendars)) {
      if (Array.isArray(info.busy) && info.busy.length > 0) {
        out[calKey.toLowerCase()] = info.busy.map(b => ({
          start_time: getLocalTimeStr(new Date(b.start)).substring(0, 5),
          end_time: getLocalTimeStr(new Date(b.end)).substring(0, 5)
        }));
      }
    }
    return out;
  } catch {
    return {};
  }
}

function buildIcsEventString({ uid, title, date, startTime, endTime, description = '', organizerEmail = 'noreply@docman.ae', attendees = [], cancelled = false }) {
  const dClean = String(date || '').replace(/-/g, '');
  const stClean = String(startTime || '10:00').replace(/:/g, '').substring(0, 4) + '00';
  const enClean = String(endTime || '11:00').replace(/:/g, '').substring(0, 4) + '00';
  const dtStamp = new Date().toISOString().replace(/[-:]/g, '').split('.')[0] + 'Z';
  const esc = (s) => String(s || '').replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\n/g, '\\n');
  const attLines = (attendees || [])
    .filter(e => e && String(e).includes('@'))
    .map(e => `ATTENDEE;CN=${esc(e)};RSVP=TRUE:mailto:${String(e).trim()}`);
  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Task Manager//UAE Schedule Engine//EN',
    'CALSCALE:GREGORIAN',
    `METHOD:${cancelled ? 'CANCEL' : 'REQUEST'}`,
    'BEGIN:VEVENT',
    `UID:${uid}@taskmanager.docman.ae`,
    `DTSTAMP:${dtStamp}`,
    `DTSTART;TZID=${APP_TIMEZONE}:${dClean}T${stClean}`,
    `DTEND;TZID=${APP_TIMEZONE}:${dClean}T${enClean}`,
    `SUMMARY:${esc(title)}`,
    `DESCRIPTION:${esc(description)}`,
    `ORGANIZER:mailto:${organizerEmail}`,
    ...attLines,
    ...(cancelled ? ['SEQUENCE:9'] : []),
    `STATUS:${cancelled ? 'CANCELLED' : 'CONFIRMED'}`,
    'END:VEVENT',
    'END:VCALENDAR'
  ].join('\r\n');
}

function makeUserFeedToken(userId, secret) {
  return crypto.createHmac('sha256', secret || JWT_SECRET).update(`cal_feed_${userId}`).digest('hex').slice(0, 24);
}

// ==========================================
// OPENROUTER AI MOM COMPILER ENGINE
// Stored in `settings` (variable = 'ceo_ai_settings' & 'ceo_ai_mom_cache')
// ==========================================
let liveOpenRouterFreeCache = { fetchedAt: 0, models: [] };

function normalizeAiModel(m) {
  if (!m || !m.id) return null;
  const id = String(m.id).trim();
  if (!id) return null;
  const isFree = Boolean(m.is_free || m.free || id.endsWith(':free') || id === 'openrouter/free');
  return {
    id,
    label: String(m.label || m.name || id).trim(),
    is_free: isFree,
    free: isFree
  };
}

async function fetchLiveOpenRouterFreeModels(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && liveOpenRouterFreeCache.models.length && (now - liveOpenRouterFreeCache.fetchedAt) < 15 * 60 * 1000) {
    return liveOpenRouterFreeCache.models;
  }
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 15000);
  try {
    const resp = await fetch('https://openrouter.ai/api/v1/models', {
      headers: { 'Accept': 'application/json' },
      signal: controller.signal
    });
    if (!resp.ok) throw new Error(`OpenRouter catalog returned HTTP ${resp.status}`);
    const data = await resp.json();
    const rawList = Array.isArray(data?.data) ? data.data : [];

    const freeModels = rawList
      .filter(m => {
        if (!m || !m.id) return false;
        const pPrompt = m.pricing?.prompt !== undefined ? Number(m.pricing.prompt) : NaN;
        const pComp = m.pricing?.completion !== undefined ? Number(m.pricing.completion) : NaN;
        const isZeroPrice = (pPrompt === 0 && pComp === 0);
        return isZeroPrice || String(m.id).endsWith(':free') || m.id === 'openrouter/free';
      })
      .map(m => ({
        id: String(m.id).trim(),
        label: String(m.name || m.id).replace(/\s*\(free\)\s*$/i, '').trim() + ' (Free)',
        context_length: Number(m.context_length) || 0,
        is_free: true,
        free: true
      }));

    // Prioritize reliable/popular providers at the top
    const priorityOrder = ['openrouter/free', 'google/', 'meta-llama/', 'qwen/', 'deepseek/', 'mistralai/', 'nvidia/'];
    freeModels.sort((a, b) => {
      const pa = priorityOrder.findIndex(p => a.id.startsWith(p));
      const pb = priorityOrder.findIndex(p => b.id.startsWith(p));
      const sa = pa === -1 ? 99 : pa;
      const sb = pb === -1 ? 99 : pb;
      if (sa !== sb) return sa - sb;
      return (b.context_length || 0) - (a.context_length || 0);
    });

    // Always include OpenRouter's built-in smart free auto-router at the top if not already present
    if (!freeModels.some(m => m.id === 'openrouter/free')) {
      freeModels.unshift({
        id: 'openrouter/free',
        label: 'OpenRouter Auto-Free Router (Free)',
        context_length: 128000,
        is_free: true,
        free: true
      });
    }

    liveOpenRouterFreeCache = { fetchedAt: now, models: freeModels };
    return freeModels;
  } finally {
    clearTimeout(timeoutId);
  }
}

async function getAiSettings() {
  const defaults = {
    enabled: false,
    provider: 'openrouter',
    base_url: 'https://openrouter.ai/api/v1/chat/completions',
    api_key: '',
    selected_model: '',
    auto_fallback_free: true,
    custom_models: [] // Configured models: [{ id, label, is_free, free }]
  };
  try {
    const [rows] = await pool.query("SELECT value FROM settings WHERE variable = 'ceo_ai_settings' LIMIT 1");
    if (!rows.length || !rows[0].value) return defaults;
    const parsed = JSON.parse(rows[0].value);
    const normalizedCustom = Array.isArray(parsed.custom_models)
      ? parsed.custom_models.map(normalizeAiModel).filter(Boolean)
      : [];
    const selected = String(parsed.selected_model || '').trim() || (normalizedCustom[0]?.id || '');
    return {
      ...defaults,
      ...parsed,
      enabled: Boolean(parsed.enabled),
      auto_fallback_free: parsed.auto_fallback_free !== false,
      base_url: String(parsed.base_url || defaults.base_url).trim(),
      selected_model: selected,
      custom_models: normalizedCustom
    };
  } catch {
    return defaults;
  }
}

async function saveAiSettings(input) {
  const current = await getAiSettings();
  const incomingKey = input.api_key !== undefined ? String(input.api_key).trim() : '';
  const finalApiKey = (!incomingKey || incomingKey.startsWith('••••')) ? current.api_key : incomingKey;
  const cleanCustom = Array.isArray(input.custom_models)
    ? input.custom_models.map(normalizeAiModel).filter(Boolean)
    : current.custom_models;

  const requestedModel = String(input.selected_model !== undefined ? input.selected_model : current.selected_model || '').trim();
  const finalSelected = requestedModel || (cleanCustom[0]?.id || '');

  const clean = {
    enabled: input.enabled !== undefined ? Boolean(input.enabled) : current.enabled,
    provider: 'openrouter',
    base_url: String(input.base_url || current.base_url || 'https://openrouter.ai/api/v1/chat/completions').trim(),
    api_key: finalApiKey,
    selected_model: finalSelected,
    auto_fallback_free: input.auto_fallback_free !== undefined ? Boolean(input.auto_fallback_free) : current.auto_fallback_free,
    custom_models: cleanCustom
  };
  const jsonStr = JSON.stringify(clean);
  const [rows] = await pool.query("SELECT id FROM settings WHERE variable = 'ceo_ai_settings' LIMIT 1");
  if (rows.length) {
    await pool.query("UPDATE settings SET value = ?, updated_at = NOW() WHERE variable = 'ceo_ai_settings'", [jsonStr]);
  } else {
    await pool.query("INSERT INTO settings (variable, value, created_at, updated_at) VALUES ('ceo_ai_settings', ?, NOW(), NOW())", [jsonStr]);
  }
  return clean;
}

async function getAiMomCache() {
  try {
    const [rows] = await pool.query("SELECT value FROM settings WHERE variable = 'ceo_ai_mom_cache' LIMIT 1");
    if (!rows.length || !rows[0].value) return {};
    const parsed = JSON.parse(rows[0].value);
    return (parsed && typeof parsed === 'object') ? parsed : {};
  } catch {
    return {};
  }
}

async function saveAiMomCache(cacheObj) {
  const keys = Object.keys(cacheObj || {});
  if (keys.length > 24) {
    keys.sort().slice(0, keys.length - 24).forEach(k => delete cacheObj[k]);
  }
  const jsonStr = JSON.stringify(cacheObj || {});
  const [rows] = await pool.query("SELECT id FROM settings WHERE variable = 'ceo_ai_mom_cache' LIMIT 1");
  if (rows.length) {
    await pool.query("UPDATE settings SET value = ?, updated_at = NOW() WHERE variable = 'ceo_ai_mom_cache'", [jsonStr]);
  } else {
    await pool.query("INSERT INTO settings (variable, value, created_at, updated_at) VALUES ('ceo_ai_mom_cache', ?, NOW(), NOW())", [jsonStr]);
  }
}

async function callOpenRouterCompletion({ messages, modelOverride = null, maxTokens = 1600, referer = 'https://task.docman.ae' }) {
  const cfg = await getAiSettings();
  if (!cfg.api_key) {
    throw new Error('OpenRouter API Key is not configured yet. Go to Settings → 🤖 AI MoM Compiler to add your key.');
  }

  const configuredModels = cfg.custom_models || [];
  const primaryModel = (modelOverride && String(modelOverride).trim()) || cfg.selected_model || (configuredModels[0]?.id || '');
  if (!primaryModel) {
    throw new Error('No AI model configured yet. Go to Settings → 🤖 AI MoM Compiler and add at least one model.');
  }
  const fallbackFreeModels = cfg.auto_fallback_free
    ? configuredModels.filter(m => m.is_free && m.id !== primaryModel).map(m => m.id)
    : [];
  const tryModels = [primaryModel, ...fallbackFreeModels.slice(0, 3)];

  let lastError = 'OpenRouter request failed';
  for (const modelId of tryModels) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 35000);
    try {
      const resp = await fetch(cfg.base_url || 'https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${cfg.api_key}`,
          'Content-Type': 'application/json',
          'HTTP-Referer': referer,
          'X-Title': 'Task Manager AI MoM Compiler'
        },
        body: JSON.stringify({
          model: modelId,
          messages,
          temperature: 0.3,
          max_tokens: maxTokens
        }),
        signal: controller.signal
      });
      const rawText = await resp.text();
      let data = {};
      try { data = JSON.parse(rawText); } catch { data = { raw: rawText }; }

      if (resp.ok && data.choices && data.choices[0]?.message?.content) {
        return {
          content: String(data.choices[0].message.content).trim(),
          modelUsed: data.model || modelId,
          usage: data.usage || null
        };
      }
      lastError = data.error?.message || data.message || `HTTP ${resp.status} on ${modelId}`;
      // If rate-limited (429) or model unavailable (404/503), try next free fallback model
      if (![429, 404, 502, 503].includes(resp.status)) break;
    } catch (err) {
      lastError = err.name === 'AbortError' ? `Timeout on ${modelId}` : err.message;
    } finally {
      clearTimeout(timeoutId);
    }
  }
  throw new Error(lastError);
}

function hhmmToMins(tStr) {
  const [h, m] = String(tStr || '00:00').split(':').map(Number);
  return (h || 0) * 60 + (m || 0);
}

function minsToHhmm(totalMins) {
  const h = Math.floor(totalMins / 60);
  const m = totalMins % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

// ==========================================
// TEAM MEMBER BREAK TIMES
// Stored in `settings` (variable = 'ceo_user_breaks')
//   kind 'recurring' = repeats on the given weekdays (0 = Sunday); skipped on off-days & holidays
//   kind 'once'      = a single date added manually from the calendar
// ==========================================
const BREAK_LABEL_MAX = 60;
const BREAK_HISTORY_DAYS = 365; // one-day breaks older than this are dropped on the next save
let breakWriteQueue = Promise.resolve();

// Throws on a database or parse error, so that a failed read is never saved back as an empty list
async function readUserBreaks() {
  const [rows] = await pool.query("SELECT value FROM settings WHERE variable = 'ceo_user_breaks' LIMIT 1");
  if (!rows.length || !rows[0].value) return [];
  const parsed = JSON.parse(rows[0].value);
  return Array.isArray(parsed.breaks) ? parsed.breaks : [];
}

// Runs read-change-save cycles one at a time so two people saving together don't overwrite each other
function updateUserBreaks(mutator) {
  const run = breakWriteQueue.then(async () => {
    const cutoff = addDaysToDateStr(getLocalDateStr(), -BREAK_HISTORY_DAYS);
    const next = mutator(await readUserBreaks()).filter(b => b.kind !== 'once' || b.date >= cutoff);
    const jsonStr = JSON.stringify({ breaks: next });
    const [rows] = await pool.query("SELECT id FROM settings WHERE variable = 'ceo_user_breaks' LIMIT 1");
    if (rows.length) {
      await pool.query("UPDATE settings SET value = ?, updated_at = NOW() WHERE variable = 'ceo_user_breaks'", [jsonStr]);
    } else {
      await pool.query("INSERT INTO settings (variable, value, created_at, updated_at) VALUES ('ceo_user_breaks', ?, NOW(), NOW())", [jsonStr]);
    }
    return next;
  });
  breakWriteQueue = run.catch(() => {});
  run.then(() => syncBreaksToGoogle(true)).catch(() => {});
  return run;
}

// ---- Breaks in the connected Google Calendar ----
// Quiet events: nobody is invited, no reminders, no e-mails, and the time is shown as free. Others see only "Break".
// `settings.ceo_break_google_events` remembers the event of each break: { key: { event_id, calendar_id, hash } }
let breakGoogleQueue = Promise.resolve();
let breakGoogleRetryAt = 0;

function syncBreaksToGoogle(now = false) {
  if (!now && Date.now() < breakGoogleRetryAt) return Promise.resolve();
  const run = breakGoogleQueue.then(async () => {
    try {
      await runBreakGoogleSync();
      breakGoogleRetryAt = 0;
    } catch (err) {
      breakGoogleRetryAt = Date.now() + 10 * 60 * 1000; // the cron tries again in 10 minutes
      addCronLog('GCAL_ERR', `Could not update breaks in Google Calendar: ${err.message}. Trying again in 10 minutes.`);
    }
  });
  breakGoogleQueue = run;
  return run;
}

async function runBreakGoogleSync() {
  const cfg = await getGoogleCalendarSettings();
  if (!cfg.enabled || !cfg.refresh_token) return;
  const today = getLocalDateStr();
  const calendarId = cfg.calendar_id || 'primary';

  // 1. What should be in Google
  const wanted = new Map();
  if (cfg.sync_breaks) {
    const breaks = await readUserBreaks();
    const calCfg = await getHolidayCalendarConfig();
    const ids = [...new Set(breaks.map(b => Number(b.user_id)))];
    const [users] = ids.length
      ? await pool.query('SELECT id, first_name, last_name FROM users WHERE status = 1 AND id IN (?)', [ids])
      : [[]];
    const names = new Map(users.map(u => [Number(u.id), `${u.first_name || ''} ${u.last_name || ''}`.trim()]));
    const dayCodes = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];
    for (const b of breaks) {
      const name = names.get(Number(b.user_id));
      if (!name) continue;
      let date = b.date;
      let recurrence = null;
      let days = [];
      if (b.kind === 'recurring') {
        days = (b.weekdays || []).filter(d => !(calCfg.weekly_off_days || []).includes(d));
        if (!days.length) continue;
        date = today;
        while (!days.includes(new Date(date + 'T12:00:00Z').getUTCDay())) date = addDaysToDateStr(date, 1);
        const time = b.start_time.replace(':', '') + '00';
        const holidays = (calCfg.holidays || []).map(h => `${h.date.replace(/-/g, '')}T${time}`).sort();
        recurrence = [`RRULE:FREQ=WEEKLY;BYDAY=${days.map(d => dayCodes[d]).join(',')}`];
        if (holidays.length) recurrence.push(`EXDATE;TZID=${APP_TIMEZONE}:${holidays.join(',')}`);
      } else if (b.date < today) {
        continue;
      }
      const key = [b.user_id, b.kind, b.date || days.join(''), b.start_time, b.end_time].join('|');
      const body = {
        status: 'confirmed',
        summary: `☕ ${name} – Break`,
        description: 'Break time, added via Task Manager',
        start: { dateTime: `${date}T${b.start_time}:00+04:00`, timeZone: APP_TIMEZONE },
        end: { dateTime: `${date}T${b.end_time}:00+04:00`, timeZone: APP_TIMEZONE },
        ...(recurrence ? { recurrence } : {}),
        transparency: 'transparent',
        colorId: '8',
        reminders: { useDefault: false, overrides: [] }
      };
      wanted.set(key, { body, hash: JSON.stringify([body.summary, recurrence, calendarId, cfg.connected_email]) });
    }
  }

  // 2. What is there already
  const [rows] = await pool.query("SELECT id, value FROM settings WHERE variable = 'ceo_break_google_events' LIMIT 1");
  const known = rows[0]?.value ? JSON.parse(rows[0].value) : {};
  const isPast = key => key.split('|')[1] === 'once' && key.split('|')[2] < today;
  const toRemove = Object.keys(known).filter(key => !wanted.has(key));
  const toSave = [...wanted].filter(([key, w]) => known[key]?.hash !== w.hash);
  if (!toRemove.length && !toSave.length) return;

  const token = await getValidGoogleAccessToken(cfg);
  if (!token) throw new Error('Google sign-in is no longer valid');
  const request = async (method, calId, eventId, body) => {
    const resp = await fetch(
      `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calId)}/events${eventId ? `/${encodeURIComponent(eventId)}` : ''}?sendUpdates=none`,
      {
        method,
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(15000)
      }
    );
    if (resp.status === 404 || resp.status === 410) return null; // no longer in Google
    const data = resp.status === 204 ? {} : await resp.json().catch(() => ({}));
    if (!resp.ok) throw new Error(data.error?.message || `Google answered ${resp.status}`);
    return data;
  };

  // 3. Update Google; what succeeded is remembered even when a later step fails
  try {
    for (const key of toRemove) {
      if (!isPast(key)) await request('DELETE', known[key].calendar_id, known[key].event_id);
      delete known[key];
    }
    for (const [key, { body, hash }] of toSave) {
      const old = known[key];
      const sameCalendar = old && old.calendar_id === calendarId;
      if (old && !sameCalendar) await request('DELETE', old.calendar_id, old.event_id).catch(() => {});
      const saved = (sameCalendar && await request('PATCH', calendarId, old.event_id, body)) || await request('POST', calendarId, null, body);
      if (!saved) throw new Error('the calendar was not found');
      known[key] = { event_id: saved.id, calendar_id: calendarId, hash };
    }
    addCronLog('GCAL', `Updated breaks in Google Calendar (${toSave.length} saved, ${toRemove.length} removed)`);
  } finally {
    const json = JSON.stringify(known);
    if (rows.length) await pool.query("UPDATE settings SET value = ?, updated_at = NOW() WHERE variable = 'ceo_break_google_events'", [json]);
    else await pool.query("INSERT INTO settings (variable, value, created_at, updated_at) VALUES ('ceo_break_google_events', ?, NOW(), NOW())", [json]);
  }
}

// Returns { value } or { error }
function parseBreakInput(raw, kind) {
  const label = String(raw?.label || '').trim().substring(0, BREAK_LABEL_MAX) || 'Break';
  const start_time = String(raw?.start_time || '').substring(0, 5);
  const end_time = String(raw?.end_time || '').substring(0, 5);
  const isTime = t => /^([01]\d|2[0-3]):[0-5]\d$/.test(t);
  if (!isTime(start_time) || !isTime(end_time)) return { error: `Break "${label}": start and end time are required.` };
  if (end_time <= start_time) return { error: `Break "${label}": end time must be after start time.` };

  const value = {
    id: `brk_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`,
    kind,
    label,
    start_time,
    end_time
  };
  if (kind === 'once') {
    const date = String(raw?.date || '');
    const dt = /^\d{4}-\d{2}-\d{2}$/.test(date) ? new Date(date + 'T12:00:00Z') : null;
    if (!dt || isNaN(dt) || dt.toISOString().substring(0, 10) !== date) return { error: `Break "${label}": a valid date is required.` };
    value.date = date;
  } else {
    const weekdays = [...new Set((Array.isArray(raw?.weekdays) ? raw.weekdays : []).map(Number).filter(d => Number.isInteger(d) && d >= 0 && d <= 6))].sort();
    if (!weekdays.length) return { error: `Break "${label}": choose at least one weekday.` };
    value.weekdays = weekdays;
  }
  return { value };
}

function parseRecurringBreakList(list) {
  if (!Array.isArray(list)) return { error: 'Break times must be a list.' };
  if (list.length > 10) return { error: 'A team member can have at most 10 regular breaks.' };
  const values = [];
  for (const raw of list) {
    const parsed = parseBreakInput(raw, 'recurring');
    if (parsed.error) return parsed;
    values.push(parsed.value);
  }
  return { values };
}

// Replaces the weekly breaks of one user; one-day breaks are kept
function saveRecurringBreaks(userId, values) {
  return updateUserBreaks(all => [
    ...all.filter(b => !(Number(b.user_id) === Number(userId) && b.kind === 'recurring')),
    ...values.map(v => ({ ...v, user_id: Number(userId) }))
  ]);
}

function canManageBreaksFor(viewer, userId) {
  return Number(viewer?.id) === Number(userId) ||
    Boolean(viewer?.isAdminOrHasAllDataAccess || viewer?.permissions?.includes('edit_users'));
}

// Breaks of one user on one date. The break's name is shown only to that user and to managers.
function getBreaksOnDate(allBreaks, userId, dateStr, calCfg, viewer) {
  const dow = new Date(dateStr + 'T12:00:00Z').getUTCDay();
  const isOff = getOffDayInfo(dateStr, calCfg).isOff;
  const showName = canManageBreaksFor(viewer, userId);
  return allBreaks
    .filter(b => Number(b.user_id) === Number(userId) &&
      (b.kind === 'once' ? b.date === dateStr : (!isOff && (b.weekdays || []).includes(dow))))
    .map(b => ({
      type: 'break',
      id: b.id,
      kind: b.kind,
      title: showName ? b.label : 'On break',
      start_time: b.start_time,
      end_time: b.end_time
    }))
    .sort((a, b) => a.start_time.localeCompare(b.start_time));
}

// Break minutes inside the 9 AM – 7 PM working day that aren't already booked
function countFreeBreakMinutes(breaks, bookedRanges) {
  const mins = new Set();
  breaks.forEach(b => {
    const end = Math.min(19 * 60, hhmmToMins(b.end_time));
    for (let m = Math.max(9 * 60, hhmmToMins(b.start_time)); m < end; m++) mins.add(m);
  });
  bookedRanges.forEach(([st, en]) => {
    for (let m = hhmmToMins(st); m < hhmmToMins(en); m++) mins.delete(m);
  });
  return mins.size;
}

async function findScheduleConflicts({ date, startTime, endTime, userIds = [], excludeMeetingId = null, bufferMinutes = 0, viewer = null }) {
  const uids = [...new Set((userIds || []).map(Number).filter(Boolean))];
  if (!date || !startTime || !endTime || uids.length === 0) return [];
  const reqStart = hhmmToMins(startTime) - (Number(bufferMinutes) || 0);
  const reqEnd = hhmmToMins(endTime) + (Number(bufferMinutes) || 0);

  const [uRows] = await pool.query('SELECT id, first_name, last_name, email FROM users WHERE id IN (?)', [uids]);
  const userMap = {};
  uRows.forEach(u => { userMap[u.id] = { name: `${u.first_name} ${u.last_name || ''}`.trim(), email: u.email || '' }; });

  const [mRows] = await pool.query(`
    SELECT m.id, m.title, m.start_date_time, m.end_date_time, mu.user_id
    FROM meetings m
    JOIN meeting_user mu ON mu.meeting_id = m.id
    WHERE DATE(m.start_date_time) = ?
      AND mu.user_id IN (?)
      ${excludeMeetingId ? 'AND m.id != ?' : ''}
  `, excludeMeetingId ? [date, uids, Number(excludeMeetingId)] : [date, uids]);

  const conflicts = [];
  mRows.forEach(m => {
    const ms = hhmmToMins(String(m.start_date_time).substring(11, 16));
    const me = hhmmToMins(String(m.end_date_time).substring(11, 16));
    if (ms < reqEnd && me > reqStart) {
      conflicts.push({
        user_id: Number(m.user_id),
        user_name: userMap[m.user_id]?.name || `User #${m.user_id}`,
        type: 'meeting',
        title: m.title,
        start_time: String(m.start_date_time).substring(11, 16),
        end_time: String(m.end_date_time).substring(11, 16)
      });
    }
  });

  const [tRows] = await pool.query(`
    SELECT t.id, t.title, tte.start_time, tte.end_time, tu.user_id
    FROM task_time_entries tte
    JOIN tasks t ON t.id = tte.task_id
    JOIN task_user tu ON tu.task_id = t.id
    WHERE tte.entry_date = ?
      AND tte.start_time IS NOT NULL AND tte.end_time IS NOT NULL
      AND tu.user_id IN (?)
  `, [date, uids]);

  tRows.forEach(t => {
    const ts = hhmmToMins(String(t.start_time).substring(0, 5));
    const te = hhmmToMins(String(t.end_time).substring(0, 5));
    if (ts < reqEnd && te > reqStart) {
      conflicts.push({
        user_id: Number(t.user_id),
        user_name: userMap[t.user_id]?.name || `User #${t.user_id}`,
        type: 'task',
        title: t.title,
        start_time: String(t.start_time).substring(0, 5),
        end_time: String(t.end_time).substring(0, 5)
      });
    }
  });

  // Breaks count from their exact start to end; the meeting buffer applies only between bookings
  const allBreaks = await readUserBreaks();
  if (allBreaks.length) {
    const calCfg = await getHolidayCalendarConfig();
    const breakStart = hhmmToMins(startTime);
    const breakEnd = hhmmToMins(endTime);
    uids.forEach(uid => {
      getBreaksOnDate(allBreaks, uid, String(date).substring(0, 10), calCfg, viewer).forEach(b => {
        if (hhmmToMins(b.start_time) < breakEnd && hhmmToMins(b.end_time) > breakStart) {
          conflicts.push({
            user_id: uid,
            user_name: userMap[uid]?.name || `User #${uid}`,
            type: 'break',
            title: b.title,
            start_time: b.start_time,
            end_time: b.end_time
          });
        }
      });
    });
  }

  return conflicts;
}

const SERIES_BREAK_CHECK_DAYS = 60; // how far ahead a repeating meeting is checked against breaks

// Break overlaps for a list of { date, start_time, end_time } meeting slots
async function findBreakConflicts({ slots, userIds, calCfg, viewer }) {
  const uids = [...new Set((userIds || []).map(Number).filter(Boolean))];
  if (!slots.length || !uids.length) return [];
  const allBreaks = (await readUserBreaks()).filter(b => uids.includes(Number(b.user_id)));
  if (!allBreaks.length) return [];
  const [users] = await pool.query('SELECT id, first_name, last_name FROM users WHERE id IN (?)', [uids]);
  return slots.flatMap(slot => users.flatMap(u =>
    getBreaksOnDate(allBreaks, u.id, slot.date, calCfg, viewer)
      .filter(b => hhmmToMins(b.start_time) < hhmmToMins(slot.end_time) && hhmmToMins(b.end_time) > hhmmToMins(slot.start_time))
      .map(b => ({
        user_id: Number(u.id),
        user_name: `${u.first_name} ${u.last_name || ''}`.trim(),
        type: 'break',
        title: b.title,
        date: slot.date,
        start_time: b.start_time,
        end_time: b.end_time
      }))
  ));
}

// Upcoming dates of a repeating meeting rule, leaving out skipDate (that one is checked on its own)
function getUpcomingSeriesSlots(rule, calCfg, skipDate) {
  const today = getLocalDateStr();
  const from = rule.starts_from > today ? rule.starts_from : today;
  return projectRecurringMeetingsForRange({
    rules: [{ ...rule, id: rule.id || 'preview', is_active: true }],
    rangeStart: from,
    rangeEnd: addDaysToDateStr(from, SERIES_BREAK_CHECK_DAYS),
    calCfg
  })
    .map(m => ({ date: m.start_date_time.substring(0, 10), start_time: m.start_time, end_time: m.end_time }))
    .filter(slot => slot.date !== skipDate);
}

// Returns the 409 body when breaks are in the way, or null when the save may go ahead.
// Lock off: anyone can continue after confirming. Lock on: only an admin can.
function getBreakConflictResponse(conflicts, { calCfg, user, confirmed }) {
  if (!conflicts.length) return null;
  const canContinue = !calCfg.prevent_double_booking || Boolean(user.isStrictAdmin);
  if (confirmed && canContinue) return null;

  // One line per person and break, with the dates it falls on
  const groups = new Map();
  conflicts.forEach(c => {
    const key = `${c.user_id}|${c.title}|${c.start_time}|${c.end_time}`;
    if (!groups.has(key)) groups.set(key, { ...c, dates: [] });
    groups.get(key).dates.push(c.date);
  });
  const lines = [...groups.values()].map(g =>
    `${g.user_name}: ${g.title} (${formatTime12h(g.start_time)} – ${formatTime12h(g.end_time)}) on ${g.dates.slice(0, 3).join(', ')}${g.dates.length > 3 ? ` and ${g.dates.length - 3} more date(s)` : ''}`
  );
  const shown = lines.slice(0, 5);
  if (lines.length > 5) shown.push(`…and ${lines.length - 5} more`);
  return {
    error: true,
    code: 'BREAK_CONFLICT',
    can_continue: canContinue,
    conflicts,
    lines: shown,
    message: `This time overlaps a break — ${shown.join('; ')}.${canContinue ? '' : ' Please choose another time.'}`
  };
}

async function getHeldWorkspaceIds() {
  const list = await getPendingWorkspaceDeletions();
  return list.map(x => Number(x.workspace_id)).filter(Boolean);
}

async function permanentlyPurgeWorkspace(wsId) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    await conn.query('DELETE FROM task_user WHERE task_id IN (SELECT id FROM tasks WHERE workspace_id = ?)', [wsId]);
    await conn.query('DELETE FROM task_time_entries WHERE workspace_id = ?', [wsId]);
    await conn.query('DELETE FROM recurring_tasks WHERE task_id IN (SELECT id FROM tasks WHERE workspace_id = ?)', [wsId]);
    await conn.query('DELETE FROM tasks WHERE workspace_id = ?', [wsId]);
    await conn.query('DELETE FROM project_user WHERE project_id IN (SELECT id FROM projects WHERE workspace_id = ?)', [wsId]);
    await conn.query('DELETE FROM client_project WHERE project_id IN (SELECT id FROM projects WHERE workspace_id = ?)', [wsId]);
    await conn.query('DELETE FROM project_tag WHERE project_id IN (SELECT id FROM projects WHERE workspace_id = ?)', [wsId]);
    await conn.query('DELETE FROM projects WHERE workspace_id = ?', [wsId]);
    await conn.query('DELETE FROM meeting_user WHERE meeting_id IN (SELECT id FROM meetings WHERE workspace_id = ?)', [wsId]);
    await conn.query('DELETE FROM client_meeting WHERE meeting_id IN (SELECT id FROM meetings WHERE workspace_id = ?)', [wsId]);
    await conn.query('DELETE FROM meetings WHERE workspace_id = ?', [wsId]);
    await conn.query('DELETE FROM user_workspace WHERE workspace_id = ?', [wsId]);
    await conn.query('DELETE FROM client_workspace WHERE workspace_id = ?', [wsId]);
    await conn.query('DELETE FROM tags WHERE workspace_id = ?', [wsId]);
    await conn.query('DELETE FROM workspaces WHERE id = ?', [wsId]);
    await conn.commit();
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

function addCronLog(type, message) {
  cronState.recentLogs.unshift({
    time: getLocalDateTimeStr(),
    type,
    message
  });
  if (cronState.recentLogs.length > 40) cronState.recentLogs.pop();
}

function slugify(str) {
  return String(str || '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9\s-]/g, '')
    .replace(/[\s_-]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'item-' + Date.now();
}

function formatTime12h(timeStr) {
  if (!timeStr) return '';
  const parts = String(timeStr).split(':');
  let h = parseInt(parts[0], 10);
  const m = parts[1] || '00';
  if (isNaN(h)) return timeStr;
  const ampm = h >= 12 ? 'PM' : 'AM';
  h = h % 12 || 12;
  return `${h}:${m} ${ampm}`;
}

// ==========================================
// SMTP EMAIL & SYSTEM NOTIFICATION ENGINE
// ==========================================
async function getEmailTransporter() {
  try {
    const [rows] = await pool.query("SELECT variable, value FROM settings WHERE variable IN ('email_settings', 'general_settings')");
    const map = {};
    rows.forEach(r => {
      try { map[r.variable] = JSON.parse(r.value); } catch (e) { map[r.variable] = {}; }
    });
    const es = map.email_settings || {};
    const gs = map.general_settings || {};
    if (!es.smtp_host || !es.email || !es.password) return null;

    const port = Number(es.smtp_port || 587);
    const secure = port === 465 || String(es.smtp_encryption).toLowerCase() === 'ssl';

    const transporter = nodemailer.createTransport({
      host: es.smtp_host,
      port,
      secure,
      auth: {
        user: es.email,
        pass: es.password
      },
      tls: { rejectUnauthorized: false }
    });

    return {
      transporter,
      fromAddress: es.email,
      companyTitle: gs.company_title || 'Docman Taskify CEO Portal'
    };
  } catch (err) {
    console.warn('SMTP config load warning:', err.message);
    return null;
  }
}

// Send Email + Insert into Laravel notifications & notification_user tables
// ==========================================
// EXECUTIVE EMAIL BRANDING & LUXURY TEMPLATE ENGINE
// Stored in `settings` (variable = 'ceo_email_branding')
// ==========================================
async function getEmailBranding() {
  const defaults = {
    brand_name: 'Docman',
    logo_url: 'https://docman.ae/docman-logo-light.png',
    header_bg: '#282319',
    accent_color: '#e4ad16',
    header_text_color: '#ffffff',
    footer_text: 'Docman • Dubai, UAE',
    website_url: 'https://docman.ae'
  };
  try {
    const [rows] = await pool.query("SELECT value FROM settings WHERE variable = 'ceo_email_branding' LIMIT 1");
    if (!rows.length || !rows[0].value) return defaults;
    const parsed = JSON.parse(rows[0].value);
    const hexOr = (val, fb) => /^#[0-9a-fA-F]{6}$/.test(String(val || '').trim()) ? String(val).trim() : fb;
    return {
      brand_name: String(parsed.brand_name || defaults.brand_name).trim(),
      logo_url: parsed.logo_url !== undefined ? String(parsed.logo_url).trim() : defaults.logo_url,
      header_bg: hexOr(parsed.header_bg, defaults.header_bg),
      accent_color: hexOr(parsed.accent_color, defaults.accent_color),
      header_text_color: hexOr(parsed.header_text_color, defaults.header_text_color),
      footer_text: String(parsed.footer_text || defaults.footer_text).trim(),
      website_url: String(parsed.website_url || defaults.website_url).trim()
    };
  } catch {
    return defaults;
  }
}

async function saveEmailBranding(input) {
  const current = await getEmailBranding();
  const hexOr = (val, fb) => /^#[0-9a-fA-F]{6}$/.test(String(val || '').trim()) ? String(val).trim() : fb;
  const clean = {
    brand_name: input.brand_name !== undefined ? String(input.brand_name).trim() || 'Docman' : current.brand_name,
    logo_url: input.logo_url !== undefined ? String(input.logo_url).trim() : current.logo_url,
    header_bg: input.header_bg !== undefined ? hexOr(input.header_bg, current.header_bg) : current.header_bg,
    accent_color: input.accent_color !== undefined ? hexOr(input.accent_color, current.accent_color) : current.accent_color,
    header_text_color: input.header_text_color !== undefined ? hexOr(input.header_text_color, current.header_text_color) : current.header_text_color,
    footer_text: input.footer_text !== undefined ? String(input.footer_text).trim() : current.footer_text,
    website_url: input.website_url !== undefined ? String(input.website_url).trim() : current.website_url
  };
  const jsonStr = JSON.stringify(clean);
  const [rows] = await pool.query("SELECT id FROM settings WHERE variable = 'ceo_email_branding' LIMIT 1");
  if (rows.length) {
    await pool.query("UPDATE settings SET value = ?, updated_at = NOW() WHERE variable = 'ceo_email_branding'", [jsonStr]);
  } else {
    await pool.query("INSERT INTO settings (variable, value, created_at, updated_at) VALUES ('ceo_email_branding', ?, NOW(), NOW())", [jsonStr]);
  }
  return clean;
}

function renderBrandedEmailHtml({ branding, recipientName = '', greeting = 'Hello', badgeLabel = 'NOTIFICATION', bodyHtml = '' }) {
  const b = branding || {
    brand_name: 'Docman',
    logo_url: 'https://docman.ae/docman-logo-light.png',
    header_bg: '#282319',
    accent_color: '#e4ad16',
    header_text_color: '#ffffff',
    footer_text: 'Docman • Dubai, UAE',
    website_url: 'https://docman.ae'
  };
  const esc = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const brandHtml = b.logo_url
    ? `<img src="${esc(b.logo_url)}" alt="${esc(b.brand_name)}" style="height:34px;max-width:190px;object-fit:contain;display:block;" />`
    : `<span style="font-size:20px;font-weight:800;letter-spacing:0.5px;color:${b.header_text_color};">${esc(b.brand_name)}</span>`;
  const siteHost = b.website_url ? b.website_url.replace(/^https?:\/\//i, '').replace(/\/$/, '') : '';

  return `
  <!DOCTYPE html>
  <html lang="en">
  <head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"></head>
  <body style="margin:0;padding:0;background-color:#f4f2ec;font-family:'Segoe UI',-apple-system,BlinkMacSystemFont,Helvetica,Arial,sans-serif;-webkit-font-smoothing:antialiased;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#f4f2ec;padding:28px 14px;">
      <tr>
        <td align="center">
          <table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background-color:#ffffff;border:1px solid #e7e2d8;border-radius:12px;overflow:hidden;box-shadow:0 4px 20px rgba(40,35,25,0.06);">
            <!-- Luxury Branded Header -->
            <tr>
              <td style="background-color:${b.header_bg};padding:22px 30px;border-bottom:3px solid ${b.accent_color};">
                <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
                  <tr>
                    <td align="left" valign="middle">${brandHtml}</td>
                    <td align="right" valign="middle">
                      <span style="display:inline-block;padding:5px 11px;border-radius:4px;border:1px solid ${b.accent_color};color:${b.accent_color};font-size:10px;font-weight:700;letter-spacing:1.4px;text-transform:uppercase;">
                        ${esc(badgeLabel)}
                      </span>
                    </td>
                  </tr>
                </table>
              </td>
            </tr>

            <!-- Main Content -->
            <tr>
              <td style="padding:30px 32px 26px 32px;color:#2c2822;font-size:14px;line-height:1.65;">
                ${recipientName ? `<p style="margin:0 0 16px 0;font-size:15px;color:#282319;">${esc(greeting)} <strong>${esc(recipientName)}</strong>,</p>` : ''}
                ${bodyHtml}
              </td>
            </tr>

            <!-- Refined Corporate Footer -->
            <tr>
              <td style="background-color:#faf8f4;border-top:1px solid #ece7dc;padding:18px 32px;">
                <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
                  <tr>
                    <td align="left" style="font-size:12px;font-weight:600;color:#4a443a;">
                      ${esc(b.footer_text || b.brand_name)}
                    </td>
                    <td align="right" style="font-size:12px;">
                      ${b.website_url ? `<a href="${esc(b.website_url)}" target="_blank" style="color:${b.header_bg};text-decoration:none;font-weight:600;border-bottom:1px solid ${b.accent_color};">${esc(siteHost)}</a>` : ''}
                    </td>
                  </tr>
                </table>
                <p style="margin:8px 0 0 0;font-size:11px;color:#8c8578;line-height:1.45;">
                  This is an official schedule &amp; workspace notification from ${esc(b.brand_name)}. Please do not reply directly unless requested.
                </p>
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </body>
  </html>`;
}

function buildExecutiveDetailTable(rows = [], { accentColor = '#e4ad16', headerBg = '#282319', ctaUrl = '', ctaLabel = '' } = {}) {
  const validRows = (rows || []).filter(r => r && r.label && r.value);
  const trHtml = validRows.map((r, idx) => `
    <tr>
      <td style="padding:10px 14px;width:32%;font-size:11px;font-weight:700;letter-spacing:0.6px;text-transform:uppercase;color:#7a7265;vertical-align:top;${idx < validRows.length - 1 ? 'border-bottom:1px solid #ece7dc;' : ''}">
        ${r.label}
      </td>
      <td style="padding:10px 14px;font-size:13.5px;color:#282319;font-weight:${r.bold ? '700' : '500'};vertical-align:top;${idx < validRows.length - 1 ? 'border-bottom:1px solid #ece7dc;' : ''}">
        ${r.value}
      </td>
    </tr>
  `).join('');

  const ctaHtml = (ctaUrl && ctaLabel) ? `
    <div style="margin-top:16px;text-align:left;">
      <a href="${ctaUrl}" target="_blank" style="display:inline-block;background-color:${headerBg};color:#ffffff;padding:11px 22px;border-radius:6px;text-decoration:none;font-weight:700;font-size:13px;border-bottom:2px solid ${accentColor};letter-spacing:0.2px;">
        ${ctaLabel}
      </a>
    </div>
  ` : '';

  return `
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:18px 0;background-color:#faf8f4;border:1px solid #e7e2d8;border-left:4px solid ${accentColor};border-radius:8px;overflow:hidden;">
      ${trHtml}
    </table>
    ${ctaHtml}
  `;
}

async function notifyUsersAndSendEmail({
  workspace_id,
  from_user_id,
  type, // 'task' | 'project' | 'meeting' | 'reminder'
  type_id,
  action = 'assigned',
  title,
  message,
  emailSubject,
  emailHtml,
  icsAttachment = null,
  user_ids = [],
  send_email = true
}) {
  const uniqueIds = [...new Set((user_ids || []).map(Number).filter(Boolean))];
  if (uniqueIds.length === 0) return { notified: 0, emailed: 0 };

  let notifiedCount = 0;
  let emailedCount = 0;

  try {
    // 1. Store in Laravel notifications + notification_user tables
    const [nRes] = await pool.query(`
      INSERT INTO notifications (workspace_id, from_id, type, type_id, action, title, message, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, NOW(), NOW())
    `, [
      workspace_id || 5,
      `u_${from_user_id || 1}`,
      type,
      type_id,
      action,
      String(title || 'Notification').substring(0, 250),
      String(message || '').substring(0, 250)
    ]);

    const notificationId = nRes.insertId;
    const nuValues = uniqueIds.map(uid => [uid, notificationId, 1, 0, null]);
    await pool.query(
      'INSERT INTO notification_user (user_id, notification_id, is_system, is_push, read_at) VALUES ?',
      [nuValues]
    );
    notifiedCount = uniqueIds.length;
  } catch (e) {
    console.warn('In-app notification insert warning:', e.message);
  }

  // 2. Dispatch Automatic Emails & WhatsApp (OpenWA) asynchronously in the background
  // so API requests & UI popups (Attendance/MoM, Meetings, Tasks, Comments, etc.) return immediately after DB save!
  if (send_email) {
    setImmediate(async () => {
      let recipients = [];
      try {
        const [rows] = await pool.query(
          'SELECT id, first_name, last_name, email, phone FROM users WHERE id IN (?) AND status = 1',
          [uniqueIds]
        );
        recipients = rows;
      } catch (recErr) {
        console.warn('Recipient lookup error:', recErr.message);
        return;
      }
      if (recipients.length === 0) return;

      // Run Email (SMTP) & WhatsApp (OpenWA) dispatches in parallel in the background
      await Promise.allSettled([
        // 2A. SMTP Email Dispatch
        (async () => {
          try {
            const mailSetup = await getEmailTransporter();
            if (!mailSetup) {
              addCronLog('EMAIL_SKIP', 'SMTP settings not configured in settings table');
              return;
            }
            const branding = await getEmailBranding();
            const badgeMap = {
              meeting: action === 'cancelled'
                ? 'MEETING CANCELLED'
                : (action === 'postponed' ? 'MEETING RESCHEDULED' : (action === 'reminder' ? 'MEETING REMINDER' : 'MEETING INVITATION')),
              task: action === 'reminder' ? 'TASK REMINDER' : (action === 'mention' ? 'MENTION' : 'TASK UPDATE'),
              project: 'PROJECT UPDATE'
            };
            const emailBadge = badgeMap[type] || 'NOTIFICATION';
            const sentEmails = [];
            for (const rec of recipients) {
              if (!rec.email) continue;
              const fullName = `${rec.first_name || ''} ${rec.last_name || ''}`.trim();
              const mailPayload = {
                from: `"${branding.brand_name || mailSetup.companyTitle}" <${mailSetup.fromAddress}>`,
                to: rec.email,
                subject: emailSubject || title,
                html: renderBrandedEmailHtml({
                  branding,
                  recipientName: fullName,
                  greeting: 'Dear',
                  badgeLabel: emailBadge,
                  bodyHtml: emailHtml || `<p style="margin:0;">${message}</p>`
                })
              };
              if (icsAttachment) {
                mailPayload.attachments = [{
                  filename: 'invite.ics',
                  content: icsAttachment,
                  contentType: `text/calendar; charset=utf-8; method=${icsAttachment.includes('METHOD:CANCEL') ? 'CANCEL' : 'REQUEST'}`
                }];
              }
              try {
                await mailSetup.transporter.sendMail(mailPayload);
                cronState.emailsDispatched++;
                sentEmails.push(rec.email);
              } catch (singleErr) {
                console.warn(`Email dispatch error for ${rec.email}:`, singleErr.message);
                addCronLog('EMAIL_ERR', `${rec.email}: ${singleErr.message}`);
              }
            }
            if (sentEmails.length > 0) {
              addCronLog('EMAIL', `Sent "${emailSubject || title}" to ${sentEmails.join(', ')}`);
            }
          } catch (mailErr) {
            console.warn('Email dispatch error:', mailErr.message);
            addCronLog('EMAIL_ERR', mailErr.message);
          }
        })(),

        // 2B. OpenWA WhatsApp Dispatch (respects per-event toggles to avoid WhatsApp load)
        (async () => {
          try {
            const waCfg = await getOpenWaSettings();
            const waEventKey = resolveOpenWaEventKey(type, action);
            const isEventEnabled = waCfg.events ? Boolean(waCfg.events[waEventKey]) : true;
            if (!waCfg.enabled || !isEventEnabled || !waCfg.base_url || !waCfg.session_id || !waCfg.api_key) return;

            const waBodyText = stripHtmlForWhatsApp(emailHtml) || String(message || '').trim();
            const sentPhones = [];
            for (const rec of recipients) {
              if (!rec.phone || !String(rec.phone).trim()) continue;
              const fullText = `*${emailSubject || title}*\n\nHi ${rec.first_name},\n${waBodyText}\n\n— Task Manager`;
              const idemKey = `tm_${type || 'n'}_${type_id || 0}_${action || 'a'}_${rec.id}_${Date.now()}`;
              const waRes = await sendOpenWaText({
                phone: rec.phone,
                text: fullText,
                idempotencyKey: idemKey,
                cfgOverride: waCfg
              });
              if (waRes.ok) {
                cronState.whatsappDispatched++;
                sentPhones.push(waRes.chatId);
              } else {
                addCronLog('WHATSAPP_ERR', `Failed to notify ${rec.first_name} (${rec.phone}): ${waRes.error}`);
              }
            }
            if (sentPhones.length > 0) {
              addCronLog('WHATSAPP', `Sent "${title}" to ${sentPhones.join(', ')}`);
            }
          } catch (waErr) {
            console.warn('WhatsApp dispatch error:', waErr.message);
            addCronLog('WHATSAPP_ERR', waErr.message);
          }
        })()
      ]);
    });
  }

  return { notified: notifiedCount, emailed: send_email ? uniqueIds.length : 0, whatsapp: send_email ? uniqueIds.length : 0, queued: Boolean(send_email) };
}

// Send Automatic Emails to Guests / External Clients (Non-blocking background dispatch)
async function sendEmailToGuests(guestsList = [], { subject, html }) {
  const validGuests = (guestsList || []).filter(g => g && g.email && String(g.email).includes('@'));
  if (validGuests.length === 0) return 0;

  setImmediate(async () => {
    try {
      const mailSetup = await getEmailTransporter();
      if (!mailSetup) return;
      const branding = await getEmailBranding();
      const sent = [];
      for (const g of validGuests) {
        try {
          await mailSetup.transporter.sendMail({
            from: `"${branding.brand_name || mailSetup.companyTitle}" <${mailSetup.fromAddress}>`,
            to: g.email.trim(),
            subject,
            html: renderBrandedEmailHtml({
              branding,
              recipientName: g.name || g.email,
              greeting: 'Dear',
              badgeLabel: 'GUEST INVITATION',
              bodyHtml: html
            })
          });
          cronState.emailsDispatched++;
          sent.push(g.email.trim());
        } catch (gErr) {
          console.warn(`Guest email error (${g.email}):`, gErr.message);
        }
      }
      if (sent.length > 0) {
        addCronLog('GUEST_EMAIL', `Sent "${subject}" to guests: ${sent.join(', ')}`);
      }
    } catch (err) {
      console.warn('Guest email dispatch warning:', err.message);
    }
  });

  return validGuests.length;
}

// Timezone-locked UAE (Asia/Dubai, GMT+04:00) Date & Time Formatters
function getUaeDateParts(d = new Date()) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: APP_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  }).formatToParts(d);
  const map = {};
  parts.forEach(p => { map[p.type] = p.value; });
  const hh = map.hour === '24' ? '00' : map.hour;
  return { y: map.year, m: map.month, day: map.day, hh, mm: map.minute, ss: map.second };
}

function getLocalDateStr(d = new Date()) {
  const p = getUaeDateParts(d);
  return `${p.y}-${p.m}-${p.day}`;
}

function getLocalTimeStr(d = new Date()) {
  const p = getUaeDateParts(d);
  return `${p.hh}:${p.mm}:${p.ss}`;
}

function getLocalDateTimeStr(d = new Date()) {
  const p = getUaeDateParts(d);
  return `${p.y}-${p.m}-${p.day} ${p.hh}:${p.mm}:${p.ss}`;
}

function addDaysToDateStr(dateStr, days) {
  const dt = new Date(String(dateStr).substring(0, 10) + 'T12:00:00Z');
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().substring(0, 10);
}

// Compute the Next Upcoming Date & Time Slot for a Recurring Rule (auto-skipping off-days/holidays if calCfg provided)
function computeNextRecurringSlotDate(rule, calCfg = null) {
  const nowStr = getLocalDateStr();
  const baseDateStr = rule.last_generated_date || rule.starts_from || nowStr;
  const dt = new Date(String(baseDateStr).substring(0, 10) + 'T12:00:00Z');
  const freq = rule.frequency || 'weekly';

  stepRecurringUtcDate(dt, freq, rule.interval_count, rule.interval_unit, rule.weekdays);

  let guard = 0;
  while (dt.toISOString().substring(0, 10) < nowStr && guard < 1500) {
    stepRecurringUtcDate(dt, freq, rule.interval_count, rule.interval_unit, rule.weekdays);
    guard++;
  }
  const candidate = dt.toISOString().substring(0, 10);
  return calCfg ? advanceToWorkingDay(candidate, calCfg) : candidate;
}

// The saved meeting of a series on a date, also when that one meeting was renamed
async function findSeriesOccurrenceId(rule, dateStr, govStore) {
  const [rows] = await pool.query('SELECT id, title FROM meetings WHERE DATE(start_date_time) = ?', [dateStr]);
  const titleKey = String(rule.title || '').trim().toLowerCase();
  const match = rows.find(r => govStore.records[r.id]?.recurring_rule_id === rule.id) ||
    rows.find(r => String(r.title || '').trim().toLowerCase() === titleKey);
  return match ? match.id : null;
}

// Saves one date of a series as a real meeting and adds its record to govStore (the caller saves the store)
async function createSeriesOccurrence(rule, dateStr, govStore) {
  const [ins] = await pool.query(`
    INSERT INTO meetings (workspace_id, user_id, title, start_date_time, end_date_time, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, NOW(), NOW())
  `, [
    rule.workspace_id || 5,
    String(rule.creator_id || 1),
    rule.title,
    `${dateStr} ${String(rule.start_time || '10:00').substring(0, 5)}:00`,
    `${dateStr} ${String(rule.end_time || '11:00').substring(0, 5)}:00`
  ]);
  const meetingId = ins.insertId;
  const userIds = [...new Set((rule.user_ids || []).map(Number).filter(Boolean))];
  if (userIds.length > 0) {
    await pool.query('INSERT INTO meeting_user (meeting_id, user_id) VALUES ?', [userIds.map(uid => [meetingId, uid])]);
  }

  const pending = () => ({ status: 'pending', note: '', updated_at: null });
  const guests = Array.isArray(rule.guests) ? rule.guests : [];
  govStore.records[meetingId] = {
    meeting_id: meetingId,
    scope: rule.scope || (userIds.length <= 2 ? 'individual' : 'team'),
    meeting_mode: rule.meeting_mode || 'on_location',
    meeting_mode_detail: rule.meeting_mode_detail || '',
    is_recurring: true,
    recurring_frequency: rule.frequency_label || rule.frequency,
    recurring_interval: rule.interval_count || 1,
    recurring_unit: rule.interval_unit || 'weeks',
    recurring_weekdays: normalizeWeekdays(rule.weekdays),
    recurring_rule_id: rule.id,
    status: 'scheduled',
    attendance: Object.fromEntries(userIds.map(uid => [uid, pending()])),
    guests,
    guest_attendance: Object.fromEntries(guests.map(g => [g.id, pending()])),
    postponed_count: 0,
    postponed_history: [],
    day_before_reminder_sent: false,
    mom_discussion: '',
    mom_highlights: '',
    mom_decisions: '',
    mom_recorded_by: null,
    mom_updated_at: null
  };
  return meetingId;
}

// Auto-project active recurring meetings across any date range (up to a full year)
// Respects company holidays/off-days, excluded (postponed/deleted) dates, and never duplicates real DB meetings.
function projectRecurringMeetingsForRange({
  rules = [],
  rangeStart,
  rangeEnd,
  existingMeetings = [],
  calCfg = null,
  filterUserId = null,
  filterWorkspaceId = null,
  heldWsIds = [],
  records = {} // governance records, so that a renamed occurrence still counts as its series' meeting that day
}) {
  const todayStr = getLocalDateStr();
  const effStart = rangeStart > todayStr ? rangeStart : todayStr;
  if (effStart > rangeEnd) return [];

  const respectOffDays = Boolean(calCfg && calCfg.pause_recurring_meetings);
  const existingKeys = new Set();
  (existingMeetings || []).forEach(m => {
    const dStr = String(m.start_date_time || m.date || '').substring(0, 10);
    const tKey = String(m.title || '').trim().toLowerCase();
    if (dStr && tKey) existingKeys.add(`${dStr}__${tKey}`);
    const seriesId = records[m.id]?.recurring_rule_id;
    if (dStr && seriesId) existingKeys.add(`${dStr}__rule:${seriesId}`);
  });

  const projected = [];
  for (const rule of (rules || [])) {
    if (!rule || !rule.is_active) continue;
    const rWsId = Number(rule.workspace_id || 0);
    if (heldWsIds.length && heldWsIds.includes(rWsId)) continue;
    if (filterWorkspaceId && rWsId !== Number(filterWorkspaceId)) continue;

    const ruleUserIds = Array.isArray(rule.user_ids) ? rule.user_ids.map(Number).filter(Boolean) : [];
    if (filterUserId && !ruleUserIds.includes(Number(filterUserId))) continue;

    const excludedSet = new Set(Array.isArray(rule.excluded_dates) ? rule.excluded_dates.map(d => String(d).substring(0, 10)) : []);
    const freq = rule.frequency || 'weekly';
    const anchorStr = String(rule.starts_from || rule.last_generated_date || todayStr).substring(0, 10);
    const dt = new Date(anchorStr + 'T12:00:00Z');
    if (isNaN(dt.getTime())) continue;

    const stepDate = (dObj) => {
      stepRecurringUtcDate(dObj, freq, rule.interval_count, rule.interval_unit, rule.weekdays);
    };

    // Fast-forward to effStart
    let safety = 0;
    while (dt.toISOString().substring(0, 10) < effStart && safety < 2000) {
      stepDate(dt);
      safety++;
    }
    // For 'weekdays', if anchor itself isn't one of the selected weekdays, advance to the first matching weekday
    if (freq === 'weekdays') {
      const wdSet = normalizeWeekdays(rule.weekdays);
      if (wdSet.length > 0 && !wdSet.includes(dt.getUTCDay())) {
        stepDate(dt);
      }
    }

    const titleKey = String(rule.title || '').trim().toLowerCase();
    const stTime = String(rule.start_time || '10:00').substring(0, 5);
    const enTime = String(rule.end_time || '11:00').substring(0, 5);
    const emittedForRule = new Set();

    let count = 0;
    while (dt.toISOString().substring(0, 10) <= rangeEnd && count < 400) {
      let candDate = dt.toISOString().substring(0, 10);
      const offInfo = respectOffDays ? getOffDayInfo(candDate, calCfg) : { isOff: false };
      // For 'weekdays', skip holidays on that weekday (don't move a "Friday only" meeting onto Saturday/Monday)
      if (offInfo.isOff && freq !== 'daily' && freq !== 'weekdays') {
        candDate = advanceToWorkingDay(candDate, calCfg);
      }
      if (candDate <= rangeEnd && !(offInfo.isOff && (freq === 'daily' || freq === 'weekdays')) && !excludedSet.has(candDate) && !existingKeys.has(`${candDate}__${titleKey}`) && !existingKeys.has(`${candDate}__rule:${rule.id}`) && !emittedForRule.has(candDate)) {
        emittedForRule.add(candDate);
        projected.push({
          id: `rec_${rule.id}_${candDate}`,
          is_projected_recurring: true,
          recurring_rule_id: rule.id,
          recurring_frequency: formatRecurringLabel(freq, rule.interval_count, rule.interval_unit, rule.weekdays),
          title: rule.title,
          workspace_id: rule.workspace_id || 5,
          start_date_time: `${candDate} ${stTime}:00`,
          end_date_time: `${candDate} ${enTime}:00`,
          start_time: stTime,
          end_time: enTime,
          user_ids: ruleUserIds.join(','),
          participants_count: ruleUserIds.length
        });
      }
      stepDate(dt);
      count++;
    }
  }
  return projected;
}

// Helper: Spawn a new occurrence of a recurring task with new date, preserved duration, time slot & assignees
async function spawnRecurringTaskOccurrence(rt, targetDateStr) {
  let durationDays = 0;
  if (rt.start_date && rt.due_date) {
    const sD = new Date(String(rt.start_date).substring(0, 10) + 'T12:00:00');
    const eD = new Date(String(rt.due_date).substring(0, 10) + 'T12:00:00');
    const diff = Math.round((eD - sD) / (1000 * 60 * 60 * 24));
    if (diff > 0 && diff < 365) durationDays = diff;
  }
  const newStartDate = targetDateStr;
  const newDueDate = durationDays > 0 ? addDaysToDateStr(targetDateStr, durationDays) : targetDateStr;

  const [insTask] = await pool.query(`
    INSERT INTO tasks
      (workspace_id, project_id, title, description, billing_type, status_id, priority_id,
       start_date, due_date, note, client_can_discuss, created_by, completion_percentage, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NOW(), NOW())
  `, [
    rt.workspace_id,
    rt.project_id,
    rt.title,
    rt.description,
    rt.billing_type || 'none',
    28, // Planned status
    rt.priority_id,
    newStartDate,
    newDueDate,
    rt.note,
    rt.client_can_discuss || 0,
    rt.created_by
  ]);

  const newTaskId = insTask.insertId;

  // Copy assignees from parent task
  const [parentAssignees] = await pool.query('SELECT user_id FROM task_user WHERE task_id = ?', [rt.task_id]);
  const assigneeIds = parentAssignees.map(a => Number(a.user_id)).filter(Boolean);
  if (assigneeIds.length > 0) {
    await pool.query('INSERT INTO task_user (task_id, user_id) VALUES ?', [assigneeIds.map(uid => [newTaskId, uid])]);
  }

  // Copy time slot from parent task into task_time_entries with the new entry_date
  const [parentSlots] = await pool.query(
    'SELECT start_time, end_time, standard_hours, user_id FROM task_time_entries WHERE task_id = ? ORDER BY id DESC LIMIT 1',
    [rt.task_id]
  );
  let slotLabel = '';
  if (parentSlots.length > 0 && parentSlots[0].start_time && parentSlots[0].end_time) {
    const ps = parentSlots[0];
    await pool.query(`
      INSERT INTO task_time_entries
        (task_id, user_id, workspace_id, entry_date, is_billable, entry_type, standard_hours, start_time, end_time, description, created_at, updated_at)
      VALUES (?, ?, ?, ?, 0, 'flexible', ?, ?, ?, 'Scheduled Recurring Time Slot', NOW(), NOW())
    `, [newTaskId, ps.user_id || `u_${assigneeIds[0] || rt.created_by}`, rt.workspace_id, newStartDate, ps.standard_hours || '02:00:00', ps.start_time, ps.end_time]);
    slotLabel = ` (${formatTime12h(ps.start_time)} - ${formatTime12h(ps.end_time)})`;
  }

  // Log status timeline & activity so it shows on Central Activity Calendar
  await pool.query(`
    INSERT INTO status_timelines (entity_id, entity_type, status, previous_status, new_color, old_color, changed_at, created_at, updated_at)
    VALUES (?, 'App\\\\Models\\\\Task', 'Planned', '-', 'secondary', NULL, NOW(), NOW(), NOW())
  `, [newTaskId]);

  await pool.query(`
    INSERT INTO activity_logs (workspace_id, actor_id, actor_type, type_id, type, activity, message, created_at, updated_at)
    VALUES (?, ?, 'user', ?, 'task', 'created', ?, NOW(), NOW())
  `, [rt.workspace_id, rt.created_by || 1, newTaskId, `Auto-Cron created recurring (${rt.frequency}) task "${rt.title}" for ${newStartDate}${slotLabel}`]);

  // Update recurring_tasks tracker with targetDateStr
  await pool.query(`
    UPDATE recurring_tasks
    SET completed_occurrences = COALESCE(completed_occurrences, 0) + 1,
        last_created_at = ?,
        updated_at = NOW()
    WHERE id = ?
  `, [`${targetDateStr} ${getLocalDateTimeStr().substring(11)}`, rt.id]);

  // Notify & Email assigned users
  if (assigneeIds.length > 0) {
    await notifyUsersAndSendEmail({
      workspace_id: rt.workspace_id,
      from_user_id: rt.created_by || 1,
      type: 'task',
      type_id: newTaskId,
      action: 'recurring_assigned',
      title: `Recurring Task Scheduled: ${rt.title}`,
      message: `Your recurring (${rt.frequency}) task "${rt.title}"${slotLabel} has been automatically scheduled for ${newStartDate}.`,
      emailSubject: `🔁 [Auto-Scheduled Task] ${rt.title}${slotLabel} — ${newStartDate}`,
      emailHtml: `
        <p>A recurring <strong>${rt.frequency}</strong> task has been automatically generated and assigned to you:</p>
        <div style="background: #f8fafc; padding: 14px; border-left: 4px solid #2563eb; margin: 14px 0;">
          <p style="margin: 0 0 6px 0;"><strong>Task:</strong> ${rt.title}</p>
          ${slotLabel ? `<p style="margin: 0 0 6px 0; color: #2563eb;"><strong>Time Slot:</strong> ${slotLabel}</p>` : ''}
          <p style="margin: 0;"><strong>Date:</strong> ${newStartDate}${newDueDate !== newStartDate ? ` to ${newDueDate}` : ''}</p>
        </div>
      `,
      user_ids: assigneeIds,
      send_email: true
    });
  }

  return { newTaskId, newStartDate, newDueDate, slotLabel };
}

// ==========================================
// AUTOMATED CRON JOB ENGINE (Runs Every 60s)
// ==========================================
async function runAutomatedCronJobs(isManual = false) {
  cronState.lastRunAt = getLocalDateTimeStr();
  const summary = { recurringCreated: 0, recurringMeetingsCreated: 0, remindersSent: 0, meetingAlerts: 0 };

  try {
    const now = new Date();
    const todayStr = getLocalDateStr(now);
    const todayNoon = new Date(todayStr + 'T12:00:00Z');
    const uaeHour = Number(getLocalTimeStr(now).substring(0, 2));
    const isBusinessHours = (uaeHour >= 9 && uaeHour < 19); // Strictly 9:00 AM – 7:00 PM UAE (never 12 AM midnight!)
    const calCfg = await getHolidayCalendarConfig();
    const todayOffInfo = getOffDayInfo(todayStr, calCfg);

    // ----------------------------------------------------
    // JOB 1: PROCESS RECURRING TASKS (recurring_tasks table — 9 AM to 7 PM UAE only)
    // ----------------------------------------------------
    if (!isBusinessHours && !isManual) {
      // Quiet hours (7 PM – 9 AM UAE): wait until 9:00 AM UAE so nobody is disturbed at midnight
    } else if (todayOffInfo.isOff && calCfg.pause_recurring_tasks) {
      const skipKey = `skip_rec_${todayStr}`;
      if (!cronState.sentMeetingAlertKeys.has(skipKey)) {
        cronState.sentMeetingAlertKeys.add(skipKey);
        addCronLog('HOLIDAY', `Paused auto-recurring tasks today (${todayStr}) — ${todayOffInfo.label}`);
      }
    } else {
      const [recTasks] = await pool.query(`
        SELECT rt.*, t.title, t.description, t.workspace_id, t.project_id, t.status_id, t.priority_id,
               t.start_date, t.due_date, t.billing_type, t.client_can_discuss, t.created_by, t.note
        FROM recurring_tasks rt
        JOIN tasks t ON t.id = rt.task_id
        WHERE rt.is_active = 1
      `);

      for (const rt of recTasks) {
        if (rt.number_of_occurrences && Number(rt.completed_occurrences || 0) >= Number(rt.number_of_occurrences)) {
          await pool.query('UPDATE recurring_tasks SET is_active = 0 WHERE id = ?', [rt.id]);
          continue;
        }

        const lastDateStr = rt.last_created_at ? String(rt.last_created_at).substring(0, 10) : null;
        if (lastDateStr === todayStr) continue; // Already generated today

        let isDue = false;
        const startsFromStr = rt.starts_from ? String(rt.starts_from).substring(0, 10) : todayStr;
        if (startsFromStr > todayStr) continue;

        if (!lastDateStr) {
          isDue = true;
        } else {
          const lastNoon = new Date(lastDateStr + 'T12:00:00Z');
          const diffDays = Math.round((todayNoon - lastNoon) / (1000 * 60 * 60 * 24));
          if (rt.frequency === 'daily' && diffDays >= 1) isDue = true;
          else if (rt.frequency === 'weekly' && diffDays >= 7) isDue = true;
          else if (rt.frequency === 'monthly' && diffDays >= 28) isDue = true;
          else if (rt.frequency === 'yearly' && diffDays >= 365) isDue = true;
        }

        if (isDue) {
          const spawned = await spawnRecurringTaskOccurrence(rt, todayStr);
          summary.recurringCreated++;
          cronState.recurringProcessed++;
          addCronLog('RECURRING', `Auto-created ${rt.frequency} task "${rt.title}" (#${spawned.newTaskId}) for ${spawned.newStartDate}${spawned.slotLabel}`);
        }
      }
    }

    // ----------------------------------------------------
    // JOB 2: PROCESS TASK REMINDERS (reminders table — UAE Asia/Dubai Time)
    // ----------------------------------------------------
    const currentTimeStr = getLocalTimeStr(now);
    const nowUaeDateTimeStr = getLocalDateTimeStr(now);
    if (todayOffInfo.isOff && calCfg.pause_task_reminders) {
      const skipRemKey = `skip_rem_${todayStr}`;
      if (!cronState.sentMeetingAlertKeys.has(skipRemKey)) {
        cronState.sentMeetingAlertKeys.add(skipRemKey);
        addCronLog('HOLIDAY', `Silenced task reminder emails today (${todayStr}) — ${todayOffInfo.label}`);
      }
    } else {
      const [dueReminders] = await pool.query(`
        SELECT r.*, t.title AS task_title, t.workspace_id, t.due_date, t.created_by
        FROM reminders r
        JOIN tasks t ON t.id = r.remindable_id
        WHERE r.is_active = 1
          AND r.remindable_type LIKE '%Task'
          AND (r.time_of_day IS NULL OR r.time_of_day <= ?)
          AND (r.last_sent_at IS NULL OR DATE(r.last_sent_at) < ?)
      `, [currentTimeStr, todayStr]);

      for (const rem of dueReminders) {
        const [assignees] = await pool.query('SELECT user_id FROM task_user WHERE task_id = ?', [rem.remindable_id]);
        const assigneeIds = assignees.map(a => a.user_id);

        await pool.query('UPDATE reminders SET last_sent_at = ?, updated_at = NOW() WHERE id = ?', [nowUaeDateTimeStr, rem.id]);

        if (assigneeIds.length > 0) {
          await notifyUsersAndSendEmail({
            workspace_id: rem.workspace_id,
            from_user_id: rem.created_by || 1,
            type: 'task',
            type_id: rem.remindable_id,
            action: 'reminder',
            title: `Task Reminder: ${rem.task_title}`,
            message: `Friendly reminder for your task "${rem.task_title}".`,
            emailSubject: `⏰ Task Reminder: ${rem.task_title}`,
            emailHtml: `
              <p>This is an automated scheduled reminder for your assigned task:</p>
              <div style="background: #fffbeb; padding: 14px; border-left: 4px solid #f59e0b; margin: 14px 0;">
                <p style="margin: 0 0 6px 0;"><strong>Task:</strong> ${rem.task_title}</p>
                <p style="margin: 0;"><strong>Due Date:</strong> ${rem.due_date ? String(rem.due_date).substring(0, 10) : 'Today'}</p>
              </div>
            `,
            user_ids: assigneeIds,
            send_email: true
          });
          summary.remindersSent++;
          cronState.remindersSent++;
          addCronLog('REMINDER', `Sent reminder for task "${rem.task_title}" (#${rem.remindable_id})`);
        }
      }
    }

    // ----------------------------------------------------
    // JOB 3: PROCESS RECURRING MEETINGS (Keep next upcoming occurrence seeded for Weekly Calendar + 1-Day Reminder)
    // ----------------------------------------------------
    const govStore = await getMeetingGovernanceStore();
    let govModified = false;

    for (const rule of govStore.recurringRules) {
      if (!rule.is_active) continue;
      // Ensure the next occurrence date is always scheduled in `meetings` (skipping weekly off-days & holidays if enabled)
      const nextTargetDate = computeNextRecurringSlotDate(rule, calCfg.pause_recurring_meetings ? calCfg : null);
      const horizonDate = addDaysToDateStr(todayStr, rule.frequency === 'daily' ? 3 : 14);
      if (nextTargetDate > horizonDate) continue;

      // Avoid duplicating if a meeting for this rule & date already exists, and don't bring back a deleted, cancelled or moved date
      if ((rule.excluded_dates || []).includes(nextTargetDate) || await findSeriesOccurrenceId(rule, nextTargetDate, govStore)) {
        if (!rule.last_generated_date || rule.last_generated_date < nextTargetDate) {
          rule.last_generated_date = nextTargetDate;
          govModified = true;
        }
        continue;
      }

      {
        const newMeetingId = await createSeriesOccurrence(rule, nextTargetDate, govStore);

        rule.last_generated_date = nextTargetDate;
        rule.completed_occurrences = Number(rule.completed_occurrences || 0) + 1;
        govModified = true;

        summary.recurringMeetingsCreated = (summary.recurringMeetingsCreated || 0) + 1;
        cronState.recurringMeetingsProcessed = (cronState.recurringMeetingsProcessed || 0) + 1;
        addCronLog('RECURRING_MEETING', `Silently seeded ${rule.frequency} ${rule.scope || 'team'} meeting "${rule.title}" (#${newMeetingId}) for ${nextTargetDate} (reminders handled 1 day & 1 hour before during 9 AM–7 PM UAE)`);
      }
    }

    // ----------------------------------------------------
    // JOB 4: 1-DAY-BEFORE ADVANCE MEETING REMINDER (Strictly 9:00 AM – 7:00 PM UAE, skips off-days/holidays)
    // Fires ONCE the day before a meeting (not at 12:00 AM midnight, and never daily for weekly meetings)
    // ----------------------------------------------------
    if (isBusinessHours && !(todayOffInfo.isOff && calCfg.pause_recurring_meetings)) {
      const tomorrowStr = addDaysToDateStr(todayStr, 1);
      const [tomorrowMeetings] = await pool.query(`
        SELECT m.*
        FROM meetings m
        WHERE DATE(m.start_date_time) = ?
      `, [tomorrowStr]);

      for (const tm of tomorrowMeetings) {
        const rec = govStore.records[tm.id] || {};
        if (rec.day_before_reminder_sent || rec.status === 'completed') continue;
        // Skip redundant 1-day-before reminder if this meeting was just scheduled today (already notified on creation)
        const createdDateStr = tm.created_at ? String(tm.created_at).substring(0, 10) : '';
        if (createdDateStr === todayStr && !rec.recurring_rule_id) continue;

        const alert1dKey = `meeting_1day_${tm.id}_${String(tm.start_date_time).substring(0, 10)}`;
        if (cronState.sentMeetingAlertKeys.has(alert1dKey)) continue;
        cronState.sentMeetingAlertKeys.add(alert1dKey);

        const mDateStr = String(tm.start_date_time).substring(0, 10);
        const mStartStr = formatTime12h(String(tm.start_date_time).substring(11, 16));
        const mEndStr = formatTime12h(String(tm.end_date_time).substring(11, 16));

        const [mUsers] = await pool.query('SELECT user_id FROM meeting_user WHERE meeting_id = ?', [tm.id]);
        const pIds = mUsers.map(u => u.user_id);

        if (pIds.length > 0) {
          await notifyUsersAndSendEmail({
            workspace_id: tm.workspace_id,
            from_user_id: Number(tm.user_id) || 1,
            type: 'meeting',
            type_id: tm.id,
            action: 'day_before_reminder',
            title: `Reminder: Meeting Tomorrow — ${tm.title}`,
            message: `Advance reminder: "${tm.title}" is scheduled for tomorrow (${mDateStr}) from ${mStartStr} to ${mEndStr}.`,
            emailSubject: `⏰ [1-Day Advance Reminder] Meeting Tomorrow: ${tm.title} (${mDateStr})`,
            emailHtml: `
              <p>This is an automated <strong>1-Day Advance Reminder</strong> that you have a scheduled meeting tomorrow:</p>
              <div style="background: #f8fafc; padding: 16px; border-left: 4px solid #059669; margin: 14px 0;">
                <p style="margin: 0 0 6px 0;"><strong>Meeting / Agenda:</strong> ${tm.title}</p>
                <p style="margin: 0 0 6px 0;"><strong>Tomorrow's Date:</strong> ${mDateStr}</p>
                <p style="margin: 0;"><strong>Time Slot:</strong> ${mStartStr} – ${mEndStr}</p>
              </div>
              <p style="font-size: 13px; color: #334155;">Please prepare your updates and highlights. Attendance will be marked on the Weekly Meeting Calendar.</p>
            `,
            user_ids: pIds,
            send_email: true
          });
        }

        const guestsList = Array.isArray(rec.guests) ? rec.guests : [];
        if (guestsList.length > 0) {
          await sendEmailToGuests(guestsList, {
            subject: `⏰ [1-Day Advance Reminder] Meeting Tomorrow: ${tm.title} (${mDateStr})`,
            html: `
              <p>This is an automated <strong>1-Day Advance Reminder</strong> that you are invited as a guest to tomorrow's meeting:</p>
              <div style="background: #f8fafc; padding: 16px; border-left: 4px solid #059669; margin: 14px 0;">
                <p style="margin: 0 0 6px 0;"><strong>Meeting / Agenda:</strong> ${tm.title}</p>
                <p style="margin: 0 0 6px 0;"><strong>Tomorrow's Date:</strong> ${mDateStr}</p>
                <p style="margin: 0;"><strong>Time Slot:</strong> ${mStartStr} – ${mEndStr}</p>
              </div>
            `
          });
        }

        govStore.records[tm.id] = {
          ...rec,
          meeting_id: tm.id,
          day_before_reminder_sent: true,
          day_before_reminder_sent_at: getLocalDateTimeStr()
        };
        govModified = true;
        summary.meetingAlerts++;
        cronState.meetingAlertsSent++;
        addCronLog('1DAY_REMINDER', `Sent 1-day-before advance reminder for "${tm.title}" (${mDateStr}) to ${pIds.length} member(s) & ${guestsList.length} guest(s)`);
      }
    }

    // ----------------------------------------------------
    // JOB 5: SAME-DAY 1-HOUR-BEFORE MEETING ALERT (Strictly 9:00 AM – 7:00 PM UAE)
    // Fires ONCE within 60 minutes before the meeting start time (persisted so restarts never duplicate)
    // ----------------------------------------------------
    if (isBusinessHours) {
      const [upcomingMeetings] = await pool.query(`
        SELECT m.*
        FROM meetings m
        WHERE DATE(m.start_date_time) = ?
          AND TIMESTAMPDIFF(MINUTE, ?, m.start_date_time) BETWEEN 0 AND 60
      `, [todayStr, nowUaeDateTimeStr]);

      for (const mt of upcomingMeetings) {
        const rec = govStore.records[mt.id] || {};
        if (rec.hour_before_reminder_sent || rec.status === 'completed') continue;

        const alertKey = `meeting_1hr_${mt.id}_${todayStr}`;
        if (cronState.sentMeetingAlertKeys.has(alertKey)) continue;
        cronState.sentMeetingAlertKeys.add(alertKey);

        const [mUsers] = await pool.query('SELECT user_id FROM meeting_user WHERE meeting_id = ?', [mt.id]);
        const pIds = mUsers.map(u => u.user_id);
        const guestsList = Array.isArray(rec.guests) ? rec.guests : [];
        const mStartStr = formatTime12h(String(mt.start_date_time).substring(11, 16));
        const mEndStr = formatTime12h(String(mt.end_date_time).substring(11, 16));

        if (pIds.length > 0) {
          await notifyUsersAndSendEmail({
            workspace_id: mt.workspace_id,
            from_user_id: Number(mt.user_id) || 1,
            type: 'meeting',
            type_id: mt.id,
            action: 'starting_soon',
            title: `Meeting Starting Soon (1 Hr): ${mt.title}`,
            message: `Reminder: Your meeting "${mt.title}" is scheduled today from ${mStartStr} to ${mEndStr}.`,
            emailSubject: `⏰ [Starting Soon] ${mt.title} — Today at ${mStartStr}`,
            emailHtml: `
              <p>This is your <strong>1-hour reminder</strong> that your scheduled meeting is starting soon:</p>
              <div style="background: #f0fdf4; padding: 14px; border-left: 4px solid #10b981; margin: 14px 0;">
                <p style="margin: 0 0 6px 0;"><strong>Meeting / Agenda:</strong> ${mt.title}</p>
                <p style="margin: 0;"><strong>Time Slot:</strong> ${todayStr} (${mStartStr} – ${mEndStr})</p>
              </div>
            `,
            user_ids: pIds,
            send_email: true
          });
        }
        if (guestsList.length > 0) {
          await sendEmailToGuests(guestsList, {
            subject: `⏰ [Starting Soon] ${mt.title} — Today at ${mStartStr}`,
            html: `
              <p>Friendly reminder that your scheduled meeting is starting within 1 hour:</p>
              <div style="background: #f0fdf4; padding: 14px; border-left: 4px solid #10b981; margin: 14px 0;">
                <p style="margin: 0 0 6px 0;"><strong>Meeting / Agenda:</strong> ${mt.title}</p>
                <p style="margin: 0;"><strong>Time Slot:</strong> ${todayStr} (${mStartStr} – ${mEndStr})</p>
              </div>
            `
          });
        }
        govStore.records[mt.id] = {
          ...rec,
          meeting_id: mt.id,
          hour_before_reminder_sent: true,
          hour_before_reminder_sent_at: getLocalDateTimeStr()
        };
        govModified = true;
        if (pIds.length > 0 || guestsList.length > 0) {
          summary.meetingAlerts++;
          cronState.meetingAlertsSent++;
          addCronLog('MEETING_ALERT', `Dispatched 1-hour-before meeting alert for "${mt.title}" (${mStartStr})`);
        }
      }
    }

    if (govModified) {
      await saveMeetingGovernanceStore(govStore);
    }

    // ----------------------------------------------------
    // JOB 5B: EXTERNAL GOOGLE CALENDAR APPOINTMENTS REMINDER (1-Day & 1-Hour Before, 9 AM – 7 PM UAE)
    // Reminds internal team (matched by email + calendar owner) and optionally external client guests
    // ----------------------------------------------------
    if (isBusinessHours && !(todayOffInfo.isOff && calCfg.pause_recurring_meetings)) {
      try {
        const gcalCfgExt = await getGoogleCalendarSettings();
        if (gcalCfgExt.enabled && gcalCfgExt.refresh_token && gcalCfgExt.remind_external_events) {
          const tomorrowStrExt = addDaysToDateStr(todayStr, 1);
          const extEvents = await fetchExternalGoogleCalendarEvents(todayStr, tomorrowStrExt, false);
          if (extEvents.length > 0) {
            const [allActiveUsers] = await pool.query('SELECT id, first_name, last_name, email FROM users WHERE status = 1 AND email IS NOT NULL');
            const userByEmail = new Map();
            allActiveUsers.forEach(u => userByEmail.set(String(u.email).trim().toLowerCase(), u));
            const ownerUser = gcalCfgExt.connected_email ? userByEmail.get(String(gcalCfgExt.connected_email).trim().toLowerCase()) : null;

            const extRemLog = await getExternalReminderLog();
            let extRemChanged = false;
            const nowMinsUae = uaeHour * 60 + Number(getLocalDateTimeStr().substring(14, 16) || 0);
            const brand = await getEmailBranding();

            for (const ev of extEvents) {
              if (ev.is_all_day) continue;
              const isTomorrow = ev.date === tomorrowStrExt;
              const isToday = ev.date === todayStr;
              const evStartMins = hhmmToMins(ev.start_time);
              const minsUntil = evStartMins - nowMinsUae;

              const trigger1d = isTomorrow && !extRemLog[`${ev.google_event_id}__1d`];
              const trigger1h = isToday && minsUntil > 0 && minsUntil <= 65 && !extRemLog[`${ev.google_event_id}__1h`];
              if (!trigger1d && !trigger1h) continue;

              const remType = trigger1h ? '1h' : '1d';
              const remLabel = trigger1h ? 'Starting in ~1 Hour' : 'Tomorrow (1-Day Advance Reminder)';

              // Match internal team members by email (fallback to connected calendar owner)
              const matchedUserIds = new Set();
              const externalGuests = [];
              const seenEmails = new Set();
              (ev.attendees || []).forEach(a => {
                if (!a.email || seenEmails.has(a.email)) return;
                seenEmails.add(a.email);
                const u = userByEmail.get(a.email);
                if (u) matchedUserIds.add(Number(u.id));
                else externalGuests.push({ name: a.name || a.email, email: a.email });
              });
              if (ev.organizer_email && userByEmail.has(ev.organizer_email)) {
                matchedUserIds.add(Number(userByEmail.get(ev.organizer_email).id));
              }
              if (matchedUserIds.size === 0 && ownerUser) {
                matchedUserIds.add(Number(ownerUser.id));
              }

              const detailCard = buildExecutiveDetailTable([
                { label: 'Appointment', value: ev.title, bold: true },
                { label: 'Source', value: 'External Google Calendar Booking' },
                { label: 'Date', value: ev.date, bold: true },
                { label: 'Time Slot', value: `${formatTime12h(ev.start_time)} – ${formatTime12h(ev.end_time)} (UAE GMT+4)`, bold: true },
                ev.location ? { label: ev.meet_link ? 'Meeting Link' : 'Location', value: ev.location } : null
              ], {
                accentColor: brand.accent_color,
                headerBg: brand.header_bg,
                ctaUrl: ev.meet_link || ev.html_link || '',
                ctaLabel: ev.meet_link ? 'Join Appointment →' : (ev.html_link ? 'Open in Google Calendar →' : '')
              });

              if (matchedUserIds.size > 0) {
                await notifyUsersAndSendEmail({
                  workspace_id: 5,
                  from_user_id: ownerUser ? ownerUser.id : 1,
                  type: 'meeting',
                  type_id: 0,
                  action: 'reminder',
                  title: `📅 External Appointment Reminder (${remLabel}): ${ev.title}`,
                  message: `Reminder: External appointment "${ev.title}" on ${ev.date} (${formatTime12h(ev.start_time)} – ${formatTime12h(ev.end_time)}).${ev.location ? ` Location/Link: ${ev.location}` : ''}`,
                  emailSubject: `[Appointment Reminder • ${remLabel}] ${ev.title} — ${ev.date} (${formatTime12h(ev.start_time)})`,
                  emailHtml: `
                    <p style="margin:0 0 8px 0;color:#4a443a;">This is an automated <strong>${remLabel}</strong> for your upcoming Google Calendar appointment:</p>
                    ${detailCard}
                  `,
                  user_ids: Array.from(matchedUserIds),
                  send_email: true
                });
              }

              if (gcalCfgExt.remind_external_guests && externalGuests.length > 0) {
                await sendEmailToGuests(externalGuests, {
                  subject: `Reminder: ${ev.title} — ${ev.date} (${formatTime12h(ev.start_time)})`,
                  html: `
                    <p style="margin:0 0 8px 0;color:#4a443a;">This is a friendly reminder for your upcoming scheduled appointment (<strong>${remLabel}</strong>):</p>
                    ${detailCard}
                  `
                });
              }

              extRemLog[`${ev.google_event_id}__${remType}`] = Date.now();
              extRemChanged = true;
              summary.meetingAlerts++;
              cronState.meetingAlertsSent++;
              addCronLog('GCAL_EXT_REM', `Sent ${remType} reminder for external Google Calendar appointment "${ev.title}" (${ev.date} ${ev.start_time})`);
            }

            if (extRemChanged) await saveExternalReminderLog(extRemLog);
          }
        }
      } catch (extErr) {
        console.warn('External Google Calendar reminder error:', extErr.message);
      }
    }

    // ----------------------------------------------------
    // JOB 5C: DAILY MANDATORY CHECKLIST AUTO-REMINDER (Once per working day at 4:00 PM UAE)
    // ----------------------------------------------------
    if (uaeHour >= 16 && uaeHour < 18 && !todayOffInfo.isOff) {
      try {
        const clStore = await getDailyChecklistStore();
        if (clStore.last_auto_remind_date !== todayStr) {
          const activeTemplates = (clStore.templates || []).filter(t => t && t.is_active !== false);
          if (activeTemplates.length > 0) {
            const byUser = new Map();
            activeTemplates.forEach(t => {
              const uid = Number(t.user_id);
              if (!byUser.has(uid)) byUser.set(uid, []);
              byUser.get(uid).push(t);
            });
            const brandCl = await getEmailBranding();
            let nudgedCount = 0;

            for (const [uid, userTemplates] of byUser.entries()) {
              const items = getChecklistEntries(userTemplates, clStore, todayStr, calCfg);
              const pending = items.filter(it => !it.log.checked);
              if (pending.length === 0) continue;

              const detailCard = buildExecutiveDetailTable([
                { label: 'Date', value: todayStr, bold: true },
                { label: 'Pending Items', value: `${pending.length} of ${items.length} remaining`, bold: true },
                { label: 'Unchecked Tasks', value: describePendingChecklist(pending) }
              ], { accentColor: brandCl.accent_color, headerBg: brandCl.header_bg });

              await notifyUsersAndSendEmail({
                workspace_id: 5,
                from_user_id: 1,
                type: 'task',
                type_id: 0,
                action: 'reminder',
                title: `✅ Checklist Reminder: ${pending.length} item(s) still pending today`,
                message: `You still have ${pending.length} unchecked mandatory checklist item(s) for ${todayStr}: ${pending.map(p => p.tpl.title).join(', ')}. Please complete and log your remarks before end of day.`,
                emailSubject: `[Checklist Reminder] ${pending.length} Mandatory Item(s) Pending — ${todayStr}`,
                emailHtml: `
                  <p style="margin:0 0 8px 0;color:#4a443a;">Friendly end-of-day reminder to complete your mandatory checklist items and record your remarks:</p>
                  ${detailCard}
                `,
                user_ids: [uid],
                send_email: true
              });
              nudgedCount++;
            }
            clStore.last_auto_remind_date = todayStr;
            await saveDailyChecklistStore(clStore);
            if (nudgedCount > 0) {
              addCronLog('CHECKLIST_REM', `Sent 4 PM daily checklist reminder to ${nudgedCount} team member(s)`);
            }
          }
        }
      } catch (clErr) {
        console.warn('Daily checklist reminder warning:', clErr.message);
      }
    }

    // ----------------------------------------------------
    // JOB 6: AUTO-PURGE WORKSPACES AFTER 30-DAY DELETION HOLD
    // ----------------------------------------------------
    const pendingWsDeletions = await getPendingWorkspaceDeletions();
    if (pendingWsDeletions.length > 0) {
      const nowMs = Date.now();
      const remaining = [];
      let purgedAny = false;
      for (const item of pendingWsDeletions) {
        const purgeMs = new Date(item.purge_at).getTime();
        if (!isNaN(purgeMs) && nowMs >= purgeMs) {
          try {
            await permanentlyPurgeWorkspace(Number(item.workspace_id));
            purgedAny = true;
            addCronLog('WS_PURGE', `Permanently removed workspace "${item.title}" (#${item.workspace_id}) after 30-day hold expired`);
          } catch (purgeErr) {
            console.warn('Workspace purge error:', purgeErr.message);
            remaining.push(item);
          }
        } else {
          remaining.push(item);
        }
      }
      if (purgedAny) {
        await savePendingWorkspaceDeletions(remaining);
      }
    }

    if (isManual) {
      addCronLog('MANUAL_RUN', `Manual cron run finished (Recurring: ${summary.recurringCreated}, Reminders: ${summary.remindersSent}, Meetings: ${summary.meetingAlerts})`);
    }
  } catch (err) {
    console.error('Cron execution error:', err.message);
    addCronLog('CRON_ERROR', err.message);
  }

  return summary;
}

// Start background cron loop every 60 seconds
setInterval(() => {
  runAutomatedCronJobs(false);
  syncBreaksToGoogle(); // does nothing when Google is already up to date
}, 60 * 1000);

// Run initial cron pass 4 seconds after boot
setTimeout(() => {
  addCronLog('SYSTEM', 'Automated Cron Scheduler initialized (60s interval)');
  runAutomatedCronJobs(false);
}, 4000);

// ==========================================
// AUTHENTICATION HELPERS & MIDDLEWARE
// ==========================================
async function verifyLaravelPassword(plain, hash) {
  if (!hash) return false;
  const normalizedHash = hash.replace(/^\$2y\$/, '$2a$');
  return bcrypt.compare(plain, normalizedHash);
}

async function hashLaravelPassword(plain) {
  const hashed = await bcrypt.hash(plain, 10);
  return hashed.replace(/^\$2[ab]\$/, '$2y$');
}

async function getUserAccessProfile(userId) {
  const [roles] = await pool.query(
    `SELECT r.id, r.name, r.guard_name
     FROM roles r
     JOIN model_has_roles mhr ON mhr.role_id = r.id
     WHERE mhr.model_id = ? AND (mhr.model_type = 'App\\\\Models\\\\User' OR mhr.model_type LIKE '%User')`,
    [userId]
  );

  const roleIds = roles.map(r => r.id);
  let permissions = [];
  if (roleIds.length > 0) {
    const [perms] = await pool.query(
      `SELECT DISTINCT p.name
       FROM permissions p
       JOIN role_has_permissions rhp ON rhp.permission_id = p.id
       WHERE rhp.role_id IN (?)`,
      [roleIds]
    );
    permissions = perms.map(p => p.name);
  }

  const [directPerms] = await pool.query(
    `SELECT DISTINCT p.name
     FROM permissions p
     JOIN model_has_permissions mhp ON mhp.permission_id = p.id
     WHERE mhp.model_id = ? AND (mhp.model_type = 'App\\\\Models\\\\User' OR mhp.model_type LIKE '%User')`,
    [userId]
  );
  for (const dp of directPerms) {
    if (!permissions.includes(dp.name)) permissions.push(dp.name);
  }

  const roleNamesLower = roles.map(r => r.name.toLowerCase());
  const isStrictAdmin =
    roleNamesLower.includes('admin') ||
    roleNamesLower.includes('super admin') ||
    roleNamesLower.includes('superadmin');
  const isSuperOrAdmin = isStrictAdmin || permissions.includes('access_all_data');

  return {
    roles,
    roleNames: roles.map(r => r.name),
    permissions,
    isStrictAdmin,
    isAdminOrHasAllDataAccess: isSuperOrAdmin
  };
}

async function logActivity(conn, { workspace_id, actor_id, type_id, type, parent_type_id = null, parent_type = null, activity, message }) {
  try {
    await conn.query(
      `INSERT INTO activity_logs (workspace_id, actor_id, actor_type, type_id, type, parent_type_id, parent_type, activity, message, created_at, updated_at)
       VALUES (?, ?, 'user', ?, ?, ?, ?, ?, ?, NOW(), NOW())`,
      [workspace_id || null, actor_id, type_id, type, parent_type_id, parent_type, activity, message]
    );
  } catch (e) {
    console.warn('Activity log warning:', e.message);
  }
}

async function authMiddleware(req, res, next) {
  try {
    let token = req.cookies?.ceo_token;
    if (!token && req.headers.authorization?.startsWith('Bearer ')) {
      token = req.headers.authorization.split(' ')[1];
    }
    if (!token) {
      return res.status(401).json({ error: true, message: 'Authentication required' });
    }
    const decoded = jwt.verify(token, JWT_SECRET);
    const [users] = await pool.query(
      'SELECT id, first_name, last_name, email, phone, photo, status, default_workspace_id FROM users WHERE id = ? LIMIT 1',
      [decoded.id]
    );
    if (!users.length || users[0].status === 0) {
      return res.status(401).json({ error: true, message: 'User account inactive or not found' });
    }
    const access = await getUserAccessProfile(users[0].id);
    req.user = { ...users[0], ...access };
    next();
  } catch (err) {
    return res.status(401).json({ error: true, message: 'Invalid or expired session' });
  }
}

// ==========================================
// 1. AUTHENTICATION ENDPOINTS
// ==========================================
app.post('/api/auth/login', async (req, res) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) {
      return res.status(400).json({ error: true, message: 'Email and password are required' });
    }
    const [users] = await pool.query('SELECT * FROM users WHERE email = ? LIMIT 1', [email.trim()]);
    if (!users.length) {
      return res.status(401).json({ error: true, message: 'Invalid email or password' });
    }
    const user = users[0];
    if (user.status === 0) {
      return res.status(403).json({ error: true, message: 'Your account is currently deactivated' });
    }
    const valid = await verifyLaravelPassword(password, user.password);
    if (!valid) {
      return res.status(401).json({ error: true, message: 'Invalid email or password' });
    }

    const access = await getUserAccessProfile(user.id);
    const token = jwt.sign(
      { id: user.id, email: user.email, isAdmin: access.isAdminOrHasAllDataAccess },
      JWT_SECRET,
      { expiresIn: '7d' }
    );

    res.cookie('ceo_token', token, {
      httpOnly: true,
      maxAge: 7 * 24 * 60 * 60 * 1000,
      sameSite: 'lax'
    });

    return res.json({
      error: false,
      message: 'Logged in successfully',
      token,
      user: {
        id: user.id,
        first_name: user.first_name,
        last_name: user.last_name,
        email: user.email,
        photo: user.photo,
        default_workspace_id: user.default_workspace_id,
        ...access
      }
    });
  } catch (err) {
    console.error('Login error:', err);
    return res.status(500).json({ error: true, message: 'Server error during login' });
  }
});

app.post('/api/auth/logout', (req, res) => {
  res.clearCookie('ceo_token');
  res.json({ error: false, message: 'Logged out' });
});

app.get('/api/auth/me', authMiddleware, async (req, res) => {
  res.json({ error: false, user: req.user });
});

app.post('/api/auth/verify-password', authMiddleware, async (req, res) => {
  try {
    const { password } = req.body;
    if (!password) return res.status(400).json({ error: true, message: 'Password is required' });
    const [rows] = await pool.query('SELECT password FROM users WHERE id = ? LIMIT 1', [req.user.id]);
    if (!rows.length) return res.status(404).json({ error: true, message: 'User not found' });
    const valid = await verifyLaravelPassword(String(password), rows[0].password);
    if (!valid) return res.status(401).json({ error: true, message: 'Incorrect password. Please try again.' });
    res.json({ error: false, message: 'Password verified' });
  } catch (err) {
    res.status(500).json({ error: true, message: err.message });
  }
});

// Helper: Load & Save Password Reset OTP Store in `settings` (`ceo_password_resets`)
async function getPasswordResetMap() {
  try {
    const [rows] = await pool.query("SELECT value FROM settings WHERE variable = 'ceo_password_resets' LIMIT 1");
    if (!rows.length || !rows[0].value) return {};
    const parsed = JSON.parse(rows[0].value);
    return (parsed && typeof parsed === 'object') ? parsed : {};
  } catch {
    return {};
  }
}

async function savePasswordResetMap(mapObj) {
  const now = Date.now();
  // Prune expired entries
  const clean = {};
  for (const [k, v] of Object.entries(mapObj || {})) {
    if (v && v.expiresAt && v.expiresAt > now) clean[k] = v;
  }
  const payload = JSON.stringify(clean);
  const [rows] = await pool.query("SELECT id FROM settings WHERE variable = 'ceo_password_resets' LIMIT 1");
  if (rows.length) {
    await pool.query("UPDATE settings SET value = ?, updated_at = NOW() WHERE variable = 'ceo_password_resets'", [payload]);
  } else {
    await pool.query("INSERT INTO settings (variable, value, created_at, updated_at) VALUES ('ceo_password_resets', ?, NOW(), NOW())", [payload]);
  }
}

// Step 1: Request 6-Digit Password Reset Code via Email
app.post('/api/auth/forgot-password', async (req, res) => {
  try {
    const emailRaw = String(req.body?.email || '').trim().toLowerCase();
    if (!emailRaw || !emailRaw.includes('@')) {
      return res.status(400).json({ error: true, message: 'Please enter a valid email address.' });
    }

    const [users] = await pool.query('SELECT id, first_name, last_name, email, status FROM users WHERE LOWER(email) = ? LIMIT 1', [emailRaw]);
    if (!users.length) {
      return res.status(404).json({ error: true, message: 'No account found with that email address.' });
    }
    const user = users[0];
    if (Number(user.status) === 0) {
      return res.status(403).json({ error: true, message: 'This account is currently deactivated. Please contact an administrator.' });
    }

    const mailSetup = await getEmailTransporter();
    if (!mailSetup) {
      return res.status(500).json({ error: true, message: 'SMTP email service is not configured yet. Please contact your Admin.' });
    }

    const otpCode = String(crypto.randomInt(100000, 999999));
    const resetMap = await getPasswordResetMap();
    resetMap[emailRaw] = {
      userId: user.id,
      code: otpCode,
      expiresAt: Date.now() + 15 * 60 * 1000, // 15 minutes
      attempts: 0
    };
    await savePasswordResetMap(resetMap);

    const loginUrl = `${req.headers['x-forwarded-proto'] || req.protocol}://${req.get('host')}`;
    await mailSetup.transporter.sendMail({
      from: `"${mailSetup.companyTitle}" <${mailSetup.fromAddress}>`,
      to: user.email,
      subject: `🔐 Password Reset Code — ${mailSetup.companyTitle}`,
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 560px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 12px; overflow: hidden;">
          <div style="background: #1d4ed8; color: #ffffff; padding: 18px 24px;">
            <h2 style="margin: 0; font-size: 17px;">Password Reset Request</h2>
          </div>
          <div style="padding: 24px; color: #334155; font-size: 14px; line-height: 1.6;">
            <p style="margin-top: 0;">Hi <strong>${user.first_name}</strong>,</p>
            <p>We received a request to reset your password for <strong>${mailSetup.companyTitle}</strong>. Enter the 6-digit verification code below on the login screen:</p>
            <div style="text-align: center; margin: 22px 0;">
              <span style="display: inline-block; padding: 14px 28px; font-size: 28px; font-weight: bold; letter-spacing: 6px; background: #eff6ff; color: #1d4ed8; border: 2px dashed #93c5fd; border-radius: 10px;">
                ${otpCode}
              </span>
            </div>
            <p style="font-size: 12px; color: #64748b;">This code expires in <strong>15 minutes</strong>. If you didn't request a password reset, you can safely ignore this email.</p>
            <p style="font-size: 12px; color: #64748b; margin-bottom: 0;">Dashboard: <a href="${loginUrl}" style="color: #2563eb;">${loginUrl}</a></p>
          </div>
        </div>
      `
    });

    cronState.emailsDispatched++;
    addCronLog('EMAIL', `Sent password reset code to ${user.email}`);
    res.json({ error: false, message: `A 6-digit reset code has been sent to ${user.email}. Please check your inbox.` });
  } catch (err) {
    res.status(500).json({ error: true, message: err.message || 'Failed to send reset email' });
  }
});

// Step 2: Verify 6-Digit Code & Set New Password
app.post('/api/auth/reset-password', async (req, res) => {
  try {
    const emailRaw = String(req.body?.email || '').trim().toLowerCase();
    const code = String(req.body?.code || '').trim();
    const newPassword = String(req.body?.new_password || '');

    if (!emailRaw || !code || !newPassword) {
      return res.status(400).json({ error: true, message: 'Email, reset code, and new password are required.' });
    }
    if (newPassword.length < 6) {
      return res.status(400).json({ error: true, message: 'New password must be at least 6 characters long.' });
    }

    const resetMap = await getPasswordResetMap();
    const entry = resetMap[emailRaw];
    if (!entry || Date.now() > entry.expiresAt) {
      return res.status(400).json({ error: true, message: 'Reset code is invalid or expired. Please request a new code.' });
    }

    if (entry.attempts >= 5) {
      delete resetMap[emailRaw];
      await savePasswordResetMap(resetMap);
      return res.status(429).json({ error: true, message: 'Too many invalid attempts. Please request a new reset code.' });
    }

    if (entry.code !== code) {
      entry.attempts = (entry.attempts || 0) + 1;
      resetMap[emailRaw] = entry;
      await savePasswordResetMap(resetMap);
      return res.status(400).json({ error: true, message: 'Incorrect reset code. Please check your email and try again.' });
    }

    const hashed = await hashLaravelPassword(newPassword);
    await pool.query('UPDATE users SET password = ?, updated_at = NOW() WHERE id = ?', [hashed, entry.userId]);

    delete resetMap[emailRaw];
    await savePasswordResetMap(resetMap);

    addCronLog('AUTH', `Password reset completed for ${emailRaw}`);
    res.json({ error: false, message: 'Your password has been updated! You can now sign in with your new password.' });
  } catch (err) {
    res.status(500).json({ error: true, message: err.message });
  }
});

// ==========================================
// 2. BOOTSTRAP & METADATA ENDPOINT
// ==========================================
app.get('/api/meta', authMiddleware, async (req, res) => {
  try {
    const isAdmin = req.user.isAdminOrHasAllDataAccess;
    const pendingDeletions = await getPendingWorkspaceDeletions();
    const heldWsIds = pendingDeletions.map(x => Number(x.workspace_id)).filter(Boolean);
    const heldNotInSql = heldWsIds.length ? `w.id NOT IN (${heldWsIds.join(',')})` : '1=1';

    let workspacesQuery = `
      SELECT w.*,
        (SELECT COUNT(*) FROM projects p WHERE p.workspace_id = w.id) AS projects_count,
        (SELECT COUNT(*) FROM tasks t WHERE t.workspace_id = w.id) AS tasks_count,
        (SELECT COUNT(*) FROM user_workspace uw WHERE uw.workspace_id = w.id) AS users_count,
        (SELECT COUNT(*) FROM client_workspace cw WHERE cw.workspace_id = w.id) AS clients_count,
        (SELECT GROUP_CONCAT(uw.user_id) FROM user_workspace uw WHERE uw.workspace_id = w.id) AS member_ids
      FROM workspaces w
      WHERE ${heldNotInSql}
    `;
    let wsParams = [];
    if (!isAdmin) {
      workspacesQuery += ` AND (w.id IN (SELECT workspace_id FROM user_workspace WHERE user_id = ?) OR w.user_id = ?)`;
      wsParams = [req.user.id, req.user.id];
    }
    workspacesQuery += ` ORDER BY w.id DESC`;

    const [
      [workspaces],
      [statuses],
      [priorities],
      [roles],
      [permissions],
      [rolePerms],
      [tags],
      [users],
      [clients]
    ] = await Promise.all([
      pool.query(workspacesQuery, wsParams),
      pool.query(`
        SELECT s.*,
          (SELECT COUNT(*) FROM projects p WHERE p.status_id = s.id) AS projects_count,
          (SELECT COUNT(*) FROM tasks t WHERE t.status_id = s.id) AS tasks_count
        FROM statuses s ORDER BY s.id ASC
      `),
      pool.query(`
        SELECT pr.*,
          (SELECT COUNT(*) FROM projects p WHERE p.priority_id = pr.id) AS projects_count,
          (SELECT COUNT(*) FROM tasks t WHERE t.priority_id = pr.id) AS tasks_count
        FROM priorities pr ORDER BY pr.id ASC
      `),
      pool.query("SELECT id, name, guard_name FROM roles WHERE guard_name = 'web' ORDER BY id ASC"),
      pool.query("SELECT id, name, guard_name FROM permissions WHERE guard_name = 'web' ORDER BY name ASC"),
      pool.query("SELECT role_id, permission_id FROM role_has_permissions"),
      pool.query('SELECT * FROM tags ORDER BY id DESC'),
      pool.query(`
        SELECT u.id, u.first_name, u.last_name, u.email, u.phone, u.photo, u.status, u.default_workspace_id, u.created_at,
          GROUP_CONCAT(DISTINCT r.name SEPARATOR ', ') AS role_names,
          GROUP_CONCAT(DISTINCT r.id SEPARATOR ',') AS role_ids,
          GROUP_CONCAT(DISTINCT uw.workspace_id SEPARATOR ',') AS workspace_ids
        FROM users u
        LEFT JOIN model_has_roles mhr ON mhr.model_id = u.id AND (mhr.model_type = 'App\\\\Models\\\\User' OR mhr.model_type LIKE '%User')
        LEFT JOIN roles r ON r.id = mhr.role_id
        LEFT JOIN user_workspace uw ON uw.user_id = u.id
        GROUP BY u.id
        ORDER BY u.first_name ASC
      `),
      pool.query(`
        SELECT c.id, c.first_name, c.last_name, c.company, c.email, c.phone, c.status, c.workspace_id, c.created_at,
          GROUP_CONCAT(DISTINCT cw.workspace_id SEPARATOR ',') AS workspace_ids,
          (SELECT COUNT(*) FROM client_project cp WHERE cp.client_id = c.id) AS projects_count
        FROM clients c
        LEFT JOIN client_workspace cw ON cw.client_id = c.id
        GROUP BY c.id
        ORDER BY c.first_name ASC
      `)
    ]);

    const rolePermMap = {};
    rolePerms.forEach(rp => {
      (rolePermMap[rp.role_id] = rolePermMap[rp.role_id] || []).push(rp.permission_id);
    });
    roles.forEach(r => {
      r.permission_ids = rolePermMap[r.id] || [];
    });

    const holidayCalendar = await getHolidayCalendarConfig();
    const todayOffInfo = getOffDayInfo(getLocalDateStr(), holidayCalendar);

    res.json({
      error: false,
      workspaces,
      pendingDeletionWorkspaces: (req.user.isStrictAdmin || req.user.permissions.includes('delete_workspaces')) ? pendingDeletions : [],
      statuses,
      priorities,
      roles,
      permissions,
      tags,
      users,
      clients,
      cronState,
      holidayCalendar,
      todayOffInfo,
      laravelUrl: process.env.LARAVEL_URL || 'http://taskify.test'
    });
  } catch (err) {
    console.error('Meta error:', err);
    res.status(500).json({ error: true, message: err.message });
  }
});

// ==========================================
// 3. CEO CENTRAL OVERVIEW & TODAY'S COMMAND
// ==========================================
app.get('/api/overview', authMiddleware, async (req, res) => {
  const startHr = process.hrtime.bigint();
  try {
    const workspaceId = req.query.workspace_id && req.query.workspace_id !== 'all' ? Number(req.query.workspace_id) : null;
    const startDate = req.query.start_date || null;
    const endDate = req.query.end_date || null;
    const isAdmin = req.user.isAdminOrHasAllDataAccess;
    const heldWsIds = await getHeldWorkspaceIds();
    const heldCsv = heldWsIds.length ? heldWsIds.join(',') : null;

    let projWhere = 'WHERE 1=1';
    let projParams = [];
    let taskWhere = 'WHERE 1=1';
    let taskParams = [];

    if (heldCsv) {
      projWhere += ` AND p.workspace_id NOT IN (${heldCsv})`;
      taskWhere += ` AND t.workspace_id NOT IN (${heldCsv})`;
    }

    if (workspaceId) {
      projWhere += ' AND p.workspace_id = ?';
      projParams.push(workspaceId);
      taskWhere += ' AND t.workspace_id = ?';
      taskParams.push(workspaceId);
    }

    if (startDate) {
      projWhere += ' AND (DATE(p.created_at) >= ? OR DATE(p.start_date) >= ?)';
      projParams.push(startDate, startDate);
      taskWhere += ' AND (DATE(t.created_at) >= ? OR DATE(t.start_date) >= ? OR DATE(t.due_date) >= ?)';
      taskParams.push(startDate, startDate, startDate);
    }

    if (endDate) {
      projWhere += ' AND (DATE(p.created_at) <= ? OR DATE(p.end_date) <= ?)';
      projParams.push(endDate, endDate);
      taskWhere += ' AND (DATE(t.created_at) <= ? OR DATE(t.due_date) <= ?)';
      taskParams.push(endDate, endDate);
    }

    if (!isAdmin) {
      projWhere += ' AND (p.id IN (SELECT project_id FROM project_user WHERE user_id = ?) OR p.created_by = ?)';
      projParams.push(req.user.id, req.user.id);
      taskWhere += ' AND (t.id IN (SELECT task_id FROM task_user WHERE user_id = ?) OR t.created_by = ? OR t.project_id IN (SELECT project_id FROM project_user WHERE user_id = ?))';
      taskParams.push(req.user.id, req.user.id, req.user.id);
    }

    // Filter for Today's Tasks & Meetings
    let todayTaskWhere = `WHERE (
      DATE(t.due_date) = CURDATE()
      OR DATE(t.start_date) = CURDATE()
      OR (t.start_date <= CURDATE() AND t.due_date >= CURDATE())
      OR t.id IN (SELECT task_id FROM task_time_entries WHERE entry_date = CURDATE())
    )`;
    const todayTaskParams = [];
    if (heldCsv) {
      todayTaskWhere += ` AND t.workspace_id NOT IN (${heldCsv})`;
    }
    if (workspaceId) {
      todayTaskWhere += ' AND t.workspace_id = ?';
      todayTaskParams.push(workspaceId);
    }
    if (!isAdmin) {
      todayTaskWhere += ' AND (t.id IN (SELECT task_id FROM task_user WHERE user_id = ?) OR t.created_by = ? OR t.project_id IN (SELECT project_id FROM project_user WHERE user_id = ?))';
      todayTaskParams.push(req.user.id, req.user.id, req.user.id);
    }

    const uidNum = Number(req.user.id);
    const heldProjSql = heldCsv ? `AND p.workspace_id NOT IN (${heldCsv})` : '';
    const heldTaskSql = heldCsv ? `AND t.workspace_id NOT IN (${heldCsv})` : '';
    const heldMeetSql = heldCsv ? `AND m.workspace_id NOT IN (${heldCsv})` : '';
    const heldP2Sql = heldCsv ? `AND p2.workspace_id NOT IN (${heldCsv})` : '';
    const heldT2Sql = heldCsv ? `AND t2.workspace_id NOT IN (${heldCsv})` : '';

    const userProjectScopeSql = `${heldProjSql} ${isAdmin ? '' : `AND (p.id IN (SELECT project_id FROM project_user WHERE user_id = ${uidNum}) OR p.created_by = ${uidNum})`}`;
    const userTaskScopeSql = `${heldTaskSql} ${isAdmin ? '' : `AND (t.id IN (SELECT task_id FROM task_user WHERE user_id = ${uidNum}) OR t.created_by = ${uidNum} OR t.project_id IN (SELECT project_id FROM project_user WHERE user_id = ${uidNum}))`}`;
    const userMeetingScopeSql = `${heldMeetSql} ${isAdmin ? '' : `AND (m.id IN (SELECT meeting_id FROM meeting_user WHERE user_id = ${uidNum}) OR m.user_id = '${uidNum}')`}`;
    const sharedProjSubSql = `${heldP2Sql} ${isAdmin ? '' : `AND p2.id IN (SELECT project_id FROM project_user WHERE user_id = ${uidNum})`}`;
    const sharedTaskSubSql = `${heldT2Sql} ${isAdmin ? '' : `AND (t2.id IN (SELECT task_id FROM task_user WHERE user_id = ${uidNum}) OR t2.created_by = ${uidNum} OR t2.project_id IN (SELECT project_id FROM project_user WHERE user_id = ${uidNum}))`}`;
    const teamWhereClauses = [];
    const teamParams = [];
    if (workspaceId) {
      teamWhereClauses.push('u.id IN (SELECT user_id FROM user_workspace WHERE workspace_id = ?)');
      teamParams.push(workspaceId);
    }
    if (!isAdmin) {
      teamWhereClauses.push(`(u.id = ${uidNum} OR u.id IN (SELECT pu_co.user_id FROM project_user pu_co WHERE pu_co.project_id IN (SELECT project_id FROM project_user WHERE user_id = ${uidNum})))`);
    }
    const teamWhereSql = teamWhereClauses.length ? `WHERE ${teamWhereClauses.join(' AND ')}` : '';

    const [
      [projectStats],
      [taskStats],
      [todayTaskStats],
      [todayTasksList],
      [todayMeetingsList],
      [projectsByStatus],
      [tasksByStatus],
      [tasksByPriority],
      [teamWorkload],
      [atRiskProjects],
      [urgentTasks],
      [recentActivity],
      [workspaceBreakdown],
      [todos],
      [leaveRequests]
    ] = await Promise.all([
      pool.query(`
        SELECT
          COUNT(*) AS total_projects,
          SUM(CASE WHEN LOWER(s.title) LIKE '%complete%' OR LOWER(s.slug) LIKE '%complete%' THEN 1 ELSE 0 END) AS completed_projects,
          SUM(CASE WHEN LOWER(s.title) LIKE '%progress%' OR LOWER(s.slug) LIKE '%progress%' THEN 1 ELSE 0 END) AS active_projects,
          SUM(CASE WHEN p.end_date IS NOT NULL AND p.end_date < CURDATE() AND (LOWER(s.title) NOT LIKE '%complete%' OR s.id IS NULL) THEN 1 ELSE 0 END) AS overdue_projects,
          COALESCE(SUM(CAST(REPLACE(p.budget, ',', '') AS DECIMAL(15,2))), 0) AS total_budget
        FROM projects p
        LEFT JOIN statuses s ON s.id = p.status_id
        ${projWhere}
      `, projParams),

      pool.query(`
        SELECT
          COUNT(*) AS total_tasks,
          SUM(CASE WHEN LOWER(s.title) LIKE '%complete%' OR t.completion_percentage = 100 THEN 1 ELSE 0 END) AS completed_tasks,
          SUM(CASE WHEN LOWER(s.title) LIKE '%progress%' THEN 1 ELSE 0 END) AS in_progress_tasks,
          SUM(CASE WHEN t.due_date IS NOT NULL AND t.due_date < CURDATE() AND (LOWER(s.title) NOT LIKE '%complete%' AND COALESCE(t.completion_percentage, 0) < 100) THEN 1 ELSE 0 END) AS overdue_tasks,
          SUM(CASE WHEN t.due_date IS NOT NULL AND DATE(t.due_date) = CURDATE() THEN 1 ELSE 0 END) AS due_today_tasks,
          ROUND(AVG(COALESCE(t.completion_percentage, CASE WHEN LOWER(s.title) LIKE '%complete%' THEN 100 ELSE 0 END)), 1) AS avg_completion
        FROM tasks t
        LEFT JOIN statuses s ON s.id = t.status_id
        ${taskWhere}
      `, taskParams),

      // Today's Task Coverage Card Stats
      pool.query(`
        SELECT
          COUNT(*) AS today_total,
          SUM(CASE WHEN LOWER(s.title) LIKE '%complete%' OR t.completion_percentage = 100 THEN 1 ELSE 0 END) AS today_covered,
          SUM(CASE WHEN (LOWER(s.title) NOT LIKE '%complete%' OR s.id IS NULL) AND COALESCE(t.completion_percentage, 0) < 100 THEN 1 ELSE 0 END) AS today_remaining
        FROM tasks t
        LEFT JOIN statuses s ON s.id = t.status_id
        ${todayTaskWhere}
      `, todayTaskParams),

      // Today's Tasks & Time-Slot Schedule List
      pool.query(`
        SELECT
          t.id, t.title, t.project_id, p.title AS project_title,
          t.workspace_id, w.title AS workspace_title,
          t.start_date, t.due_date, t.completion_percentage,
          s.id AS status_id, s.title AS status_title, s.color AS status_color,
          pr.id AS priority_id, pr.title AS priority_title, pr.color AS priority_color,
          (SELECT GROUP_CONCAT(CONCAT(u.first_name, ' ', u.last_name) SEPARATOR ', ')
           FROM task_user tu JOIN users u ON u.id = tu.user_id WHERE tu.task_id = t.id) AS assignees,
          (SELECT tte.start_time FROM task_time_entries tte WHERE tte.task_id = t.id ORDER BY tte.id DESC LIMIT 1) AS start_time,
          (SELECT tte.end_time FROM task_time_entries tte WHERE tte.task_id = t.id ORDER BY tte.id DESC LIMIT 1) AS end_time,
          (SELECT rt.frequency FROM recurring_tasks rt WHERE rt.task_id = t.id AND rt.is_active = 1 LIMIT 1) AS recurring_frequency
        FROM tasks t
        LEFT JOIN projects p ON p.id = t.project_id
        LEFT JOIN workspaces w ON w.id = t.workspace_id
        LEFT JOIN statuses s ON s.id = t.status_id
        LEFT JOIN priorities pr ON pr.id = t.priority_id
        ${todayTaskWhere}
        ORDER BY
          CASE WHEN start_time IS NOT NULL THEN 0 ELSE 1 END ASC,
          start_time ASC,
          t.id DESC
      `, todayTaskParams),

      // Today's & Upcoming Meetings / Agendas
      pool.query(`
        SELECT
          m.*, w.title AS workspace_title,
          DATE(m.start_date_time) = CURDATE() AS is_today,
          (SELECT GROUP_CONCAT(CONCAT(u.first_name, ' ', u.last_name) SEPARATOR ', ')
           FROM meeting_user mu JOIN users u ON u.id = mu.user_id WHERE mu.meeting_id = m.id) AS participants
        FROM meetings m
        LEFT JOIN workspaces w ON w.id = m.workspace_id
        WHERE DATE(m.start_date_time) >= CURDATE()
          ${workspaceId ? 'AND m.workspace_id = ?' : ''}
          ${userMeetingScopeSql}
        ORDER BY m.start_date_time ASC
        LIMIT 15
      `, workspaceId ? [workspaceId] : []),

      pool.query(`
        SELECT s.id, COALESCE(s.title, 'Unassigned') AS title, COALESCE(s.color, 'secondary') AS color, COUNT(p.id) AS count
        FROM statuses s
        LEFT JOIN projects p ON p.status_id = s.id ${workspaceId ? 'AND p.workspace_id = ?' : ''} ${userProjectScopeSql}
        GROUP BY s.id, s.title, s.color
        ORDER BY s.id ASC
      `, workspaceId ? [workspaceId] : []),

      pool.query(`
        SELECT s.id, COALESCE(s.title, 'Unassigned') AS title, COALESCE(s.color, 'secondary') AS color, COUNT(t.id) AS count
        FROM statuses s
        LEFT JOIN tasks t ON t.status_id = s.id ${workspaceId ? 'AND t.workspace_id = ?' : ''} ${userTaskScopeSql}
        GROUP BY s.id, s.title, s.color
        ORDER BY s.id ASC
      `, workspaceId ? [workspaceId] : []),

      pool.query(`
        SELECT pr.id, COALESCE(pr.title, 'No Priority') AS title, COALESCE(pr.color, 'secondary') AS color, COUNT(t.id) AS count
        FROM priorities pr
        LEFT JOIN tasks t ON t.priority_id = pr.id ${workspaceId ? 'AND t.workspace_id = ?' : ''} ${userTaskScopeSql}
        GROUP BY pr.id, pr.title, pr.color
        ORDER BY pr.id ASC
      `, workspaceId ? [workspaceId] : []),

      pool.query(`
        SELECT
          u.id, u.first_name, u.last_name, u.email, u.photo, u.status,
          GROUP_CONCAT(DISTINCT r.name SEPARATOR ', ') AS role_name,
          (SELECT COUNT(DISTINCT pu.project_id) FROM project_user pu JOIN projects p2 ON p2.id = pu.project_id WHERE pu.user_id = u.id ${workspaceId ? 'AND p2.workspace_id = ' + Number(workspaceId) : ''} ${sharedProjSubSql}) AS assigned_projects,
          (SELECT COUNT(DISTINCT tu.task_id) FROM task_user tu JOIN tasks t2 ON t2.id = tu.task_id WHERE tu.user_id = u.id ${workspaceId ? 'AND t2.workspace_id = ' + Number(workspaceId) : ''} ${sharedTaskSubSql}) AS total_tasks,
          (SELECT COUNT(DISTINCT tu.task_id) FROM task_user tu JOIN tasks t2 ON t2.id = tu.task_id LEFT JOIN statuses s2 ON s2.id = t2.status_id WHERE tu.user_id = u.id ${workspaceId ? 'AND t2.workspace_id = ' + Number(workspaceId) : ''} ${sharedTaskSubSql} AND (LOWER(s2.title) LIKE '%complete%' OR t2.completion_percentage = 100)) AS completed_tasks,
          (SELECT COUNT(DISTINCT tu.task_id) FROM task_user tu JOIN tasks t2 ON t2.id = tu.task_id LEFT JOIN statuses s2 ON s2.id = t2.status_id WHERE tu.user_id = u.id ${workspaceId ? 'AND t2.workspace_id = ' + Number(workspaceId) : ''} ${sharedTaskSubSql} AND (LOWER(s2.title) NOT LIKE '%complete%' OR s2.id IS NULL) AND COALESCE(t2.completion_percentage, 0) < 100) AS open_tasks,
          (SELECT COUNT(DISTINCT tu.task_id) FROM task_user tu JOIN tasks t2 ON t2.id = tu.task_id LEFT JOIN statuses s2 ON s2.id = t2.status_id WHERE tu.user_id = u.id ${workspaceId ? 'AND t2.workspace_id = ' + Number(workspaceId) : ''} ${sharedTaskSubSql} AND t2.due_date IS NOT NULL AND t2.due_date < CURDATE() AND (LOWER(s2.title) NOT LIKE '%complete%' OR s2.id IS NULL) AND COALESCE(t2.completion_percentage, 0) < 100) AS overdue_tasks
        FROM users u
        LEFT JOIN model_has_roles mhr ON mhr.model_id = u.id AND (mhr.model_type = 'App\\\\Models\\\\User' OR mhr.model_type LIKE '%User')
        LEFT JOIN roles r ON r.id = mhr.role_id
        ${teamWhereSql}
        GROUP BY u.id
        ORDER BY open_tasks DESC, total_tasks DESC
      `, teamParams),

      pool.query(`
        SELECT
          p.id, p.title, p.workspace_id, w.title AS workspace_title,
          p.start_date, p.end_date, p.budget, p.is_favorite,
          s.id AS status_id, s.title AS status_title, s.color AS status_color,
          pr.id AS priority_id, pr.title AS priority_title, pr.color AS priority_color,
          (SELECT COUNT(*) FROM tasks t WHERE t.project_id = p.id) AS total_tasks,
          (SELECT COUNT(*) FROM tasks t LEFT JOIN statuses ts ON ts.id = t.status_id WHERE t.project_id = p.id AND (LOWER(ts.title) LIKE '%complete%' OR t.completion_percentage = 100)) AS completed_tasks,
          (SELECT COUNT(*) FROM tasks t LEFT JOIN statuses ts ON ts.id = t.status_id WHERE t.project_id = p.id AND t.due_date IS NOT NULL AND t.due_date < CURDATE() AND (LOWER(ts.title) NOT LIKE '%complete%' OR ts.id IS NULL) AND COALESCE(t.completion_percentage, 0) < 100) AS overdue_tasks,
          (SELECT COUNT(*) FROM comments c WHERE c.commentable_id = p.id AND c.commentable_type LIKE '%Project' AND c.deleted_at IS NULL) AS comments_count
        FROM projects p
        LEFT JOIN workspaces w ON w.id = p.workspace_id
        LEFT JOIN statuses s ON s.id = p.status_id
        LEFT JOIN priorities pr ON pr.id = p.priority_id
        ${projWhere}
        ORDER BY overdue_tasks DESC, p.updated_at DESC
        LIMIT 20
      `, projParams),

      pool.query(`
        SELECT
          t.id, t.title, t.project_id, p.title AS project_title,
          t.workspace_id, w.title AS workspace_title,
          t.start_date, t.due_date, t.completion_percentage,
          s.id AS status_id, s.title AS status_title, s.color AS status_color,
          pr.id AS priority_id, pr.title AS priority_title, pr.color AS priority_color,
          (SELECT GROUP_CONCAT(CONCAT(u.first_name, ' ', u.last_name) SEPARATOR ', ')
           FROM task_user tu JOIN users u ON u.id = tu.user_id WHERE tu.task_id = t.id) AS assignees,
          (SELECT tte.start_time FROM task_time_entries tte WHERE tte.task_id = t.id ORDER BY tte.id DESC LIMIT 1) AS start_time,
          (SELECT tte.end_time FROM task_time_entries tte WHERE tte.task_id = t.id ORDER BY tte.id DESC LIMIT 1) AS end_time,
          (SELECT rt.frequency FROM recurring_tasks rt WHERE rt.task_id = t.id AND rt.is_active = 1 LIMIT 1) AS recurring_frequency
        FROM tasks t
        LEFT JOIN projects p ON p.id = t.project_id
        LEFT JOIN workspaces w ON w.id = t.workspace_id
        LEFT JOIN statuses s ON s.id = t.status_id
        LEFT JOIN priorities pr ON pr.id = t.priority_id
        ${taskWhere} AND (LOWER(s.title) NOT LIKE '%complete%' OR s.id IS NULL)
        ORDER BY
          CASE WHEN t.due_date IS NOT NULL AND t.due_date < CURDATE() THEN 0 ELSE 1 END ASC,
          CASE WHEN LOWER(pr.title) = 'high' THEN 0 WHEN LOWER(pr.title) = 'medium' THEN 1 ELSE 2 END ASC,
          t.due_date ASC,
          t.id DESC
        LIMIT 20
      `, taskParams),

      pool.query(`
        SELECT a.id, a.workspace_id, w.title AS workspace_title, a.actor_id, a.actor_type,
          a.type, a.type_id, a.activity, a.message, a.created_at,
          CONCAT(u.first_name, ' ', u.last_name) AS actor_name
        FROM activity_logs a
        LEFT JOIN workspaces w ON w.id = a.workspace_id
        LEFT JOIN users u ON u.id = a.actor_id AND a.actor_type = 'user'
        ${workspaceId ? 'WHERE a.workspace_id = ?' : ''}
        ORDER BY a.id DESC
        LIMIT 30
      `, workspaceId ? [workspaceId] : []),

      pool.query(`
        SELECT
          w.id, w.title, w.is_primary,
          (SELECT COUNT(*) FROM projects p WHERE p.workspace_id = w.id) AS projects_count,
          (SELECT COUNT(*) FROM tasks t WHERE t.workspace_id = w.id) AS tasks_count,
          (SELECT COUNT(*) FROM tasks t LEFT JOIN statuses s ON s.id = t.status_id WHERE t.workspace_id = w.id AND (LOWER(s.title) LIKE '%complete%' OR t.completion_percentage = 100)) AS completed_tasks_count,
          (SELECT COUNT(*) FROM user_workspace uw WHERE uw.workspace_id = w.id) AS members_count
        FROM workspaces w
        ORDER BY projects_count DESC, tasks_count DESC
      `),

      pool.query(`
        SELECT td.*
        FROM todos td
        WHERE td.creator_id = ?
        ORDER BY td.is_completed ASC, td.id DESC
        LIMIT 25
      `, [req.user.id]),

      pool.query(`
        SELECT lr.*, CONCAT(u.first_name, ' ', u.last_name) AS user_name, w.title AS workspace_title
        FROM leave_requests lr
        LEFT JOIN users u ON u.id = lr.user_id
        LEFT JOIN workspaces w ON w.id = lr.workspace_id
        ${workspaceId ? 'WHERE lr.workspace_id = ?' : ''}
        ORDER BY lr.id DESC
        LIMIT 20
      `, workspaceId ? [workspaceId] : [])
    ]);

    const queryTimeMs = Number(process.hrtime.bigint() - startHr) / 1e6;

    res.json({
      error: false,
      queryTimeMs: Number(queryTimeMs.toFixed(2)),
      projectStats: projectStats[0] || {},
      taskStats: taskStats[0] || {},
      todayTaskStats: todayTaskStats[0] || { today_total: 0, today_covered: 0, today_remaining: 0 },
      todayTasksList,
      todayMeetingsList,
      projectsByStatus,
      tasksByStatus,
      tasksByPriority,
      teamWorkload,
      atRiskProjects,
      urgentTasks,
      recentActivity,
      workspaceBreakdown,
      todos,
      leaveRequests,
      cronState
    });
  } catch (err) {
    console.error('Overview error:', err);
    res.status(500).json({ error: true, message: err.message });
  }
});

// ==========================================
// 3B. EXECUTIVE DAILY ACTIVITY CALENDAR (Done, Started, Planned, Meetings & Activity per Day)
// ==========================================
app.get('/api/calendar-activity', authMiddleware, async (req, res) => {
  try {
    const month = (req.query.month && /^\d{4}-\d{2}$/.test(req.query.month))
      ? req.query.month
      : new Date().toISOString().substring(0, 7);
    const workspaceId = req.query.workspace_id && req.query.workspace_id !== 'all' ? Number(req.query.workspace_id) : null;
    const isAdmin = req.user.isAdminOrHasAllDataAccess;
    const uidNum = Number(req.user.id);
    const heldWsIds = await getHeldWorkspaceIds();
    const heldCsv = heldWsIds.length ? heldWsIds.join(',') : null;

    const monthStart = `${month}-01`;
    const [yr, mo] = month.split('-').map(Number);
    const lastDay = new Date(yr, mo, 0).getDate();
    const monthEnd = `${month}-${String(lastDay).padStart(2, '0')}`;

    const taskScopeSql = `${heldCsv ? `AND t.workspace_id NOT IN (${heldCsv})` : ''} ${isAdmin ? '' : `AND (t.id IN (SELECT task_id FROM task_user WHERE user_id = ${uidNum}) OR t.created_by = ${uidNum} OR t.project_id IN (SELECT project_id FROM project_user WHERE user_id = ${uidNum}))`}`;
    const meetingScopeSql = `${heldCsv ? `AND m.workspace_id NOT IN (${heldCsv})` : ''} ${isAdmin ? '' : `AND (m.id IN (SELECT meeting_id FROM meeting_user WHERE user_id = ${uidNum}) OR m.user_id = '${uidNum}')`}`;
    const activityScopeSql = `${heldCsv ? `AND a.workspace_id NOT IN (${heldCsv})` : ''} ${isAdmin ? '' : `AND (a.actor_id = ${uidNum} OR (a.type = 'project' AND a.type_id IN (SELECT project_id FROM project_user WHERE user_id = ${uidNum})) OR (a.type = 'task' AND a.type_id IN (SELECT task_id FROM task_user WHERE user_id = ${uidNum})))`}`;

    const [
      [tasks],
      [timelines],
      [meetings],
      [activities]
    ] = await Promise.all([
      pool.query(`
        SELECT
          t.id, t.title, t.project_id, p.title AS project_title,
          t.start_date, t.due_date, t.created_at, t.updated_at, t.completion_percentage,
          s.title AS status_title, s.color AS status_color,
          pr.title AS priority_title, pr.color AS priority_color,
          (SELECT GROUP_CONCAT(CONCAT(u.first_name, ' ', u.last_name) SEPARATOR ', ')
           FROM task_user tu JOIN users u ON u.id = tu.user_id WHERE tu.task_id = t.id) AS assignees,
          (SELECT tte.start_time FROM task_time_entries tte WHERE tte.task_id = t.id ORDER BY tte.id DESC LIMIT 1) AS start_time,
          (SELECT tte.end_time FROM task_time_entries tte WHERE tte.task_id = t.id ORDER BY tte.id DESC LIMIT 1) AS end_time
        FROM tasks t
        LEFT JOIN projects p ON p.id = t.project_id
        LEFT JOIN statuses s ON s.id = t.status_id
        LEFT JOIN priorities pr ON pr.id = t.priority_id
        WHERE (
          (t.start_date BETWEEN ? AND ?)
          OR (t.due_date BETWEEN ? AND ?)
          OR (DATE(t.created_at) BETWEEN ? AND ?)
          OR (DATE(t.updated_at) BETWEEN ? AND ?)
        )
        ${workspaceId ? 'AND t.workspace_id = ?' : ''}
        ${taskScopeSql}
        ORDER BY t.id DESC
      `, workspaceId
        ? [monthStart, monthEnd, monthStart, monthEnd, monthStart, monthEnd, monthStart, monthEnd, workspaceId]
        : [monthStart, monthEnd, monthStart, monthEnd, monthStart, monthEnd, monthStart, monthEnd]
      ),

      pool.query(`
        SELECT st.entity_id, st.status, st.previous_status, st.new_color, st.changed_at, st.created_at,
               t.title AS task_title, p.title AS project_title
        FROM status_timelines st
        JOIN tasks t ON t.id = st.entity_id
        LEFT JOIN projects p ON p.id = t.project_id
        WHERE st.entity_type LIKE '%Task'
          AND DATE(COALESCE(st.changed_at, st.created_at)) BETWEEN ? AND ?
          ${workspaceId ? 'AND t.workspace_id = ?' : ''}
          ${taskScopeSql}
        ORDER BY st.id DESC
      `, workspaceId ? [monthStart, monthEnd, workspaceId] : [monthStart, monthEnd]),

      pool.query(`
        SELECT m.id, m.title, m.start_date_time, m.end_date_time, w.title AS workspace_title,
          (SELECT GROUP_CONCAT(CONCAT(u.first_name, ' ', u.last_name) SEPARATOR ', ')
           FROM meeting_user mu JOIN users u ON u.id = mu.user_id WHERE mu.meeting_id = m.id) AS participants
        FROM meetings m
        LEFT JOIN workspaces w ON w.id = m.workspace_id
        WHERE DATE(m.start_date_time) BETWEEN ? AND ?
          ${workspaceId ? 'AND m.workspace_id = ?' : ''}
          ${meetingScopeSql}
        ORDER BY m.start_date_time ASC
      `, workspaceId ? [monthStart, monthEnd, workspaceId] : [monthStart, monthEnd]),

      pool.query(`
        SELECT a.id, a.type, a.type_id, a.activity, a.message, a.created_at,
               CONCAT(u.first_name, ' ', u.last_name) AS actor_name
        FROM activity_logs a
        LEFT JOIN users u ON u.id = a.actor_id AND a.actor_type = 'user'
        WHERE DATE(a.created_at) BETWEEN ? AND ?
          ${workspaceId ? 'AND a.workspace_id = ?' : ''}
          ${activityScopeSql}
        ORDER BY a.id DESC
        LIMIT 250
      `, workspaceId ? [monthStart, monthEnd, workspaceId] : [monthStart, monthEnd])
    ]);

    const days = {};
    const ensureDay = (dStr) => {
      if (!dStr || dStr < monthStart || dStr > monthEnd) return null;
      if (!days[dStr]) {
        days[dStr] = { done: [], started: [], planned: [], meetings: [], activities: [] };
      }
      return days[dStr];
    };
    const pushUnique = (arr, item, key = 'id') => {
      if (!arr.some(x => x[key] === item[key])) arr.push(item);
    };

    // Map latest completion / in-progress dates from status_timelines
    const timelineDoneDate = {};
    const timelineStartedDate = {};
    timelines.forEach(tl => {
      const dt = String(tl.changed_at || tl.created_at || '').substring(0, 10);
      const stLow = String(tl.status || '').toLowerCase();
      if (stLow.includes('complete') && !timelineDoneDate[tl.entity_id]) {
        timelineDoneDate[tl.entity_id] = dt;
      } else if (stLow.includes('progress') && !timelineStartedDate[tl.entity_id]) {
        timelineStartedDate[tl.entity_id] = dt;
      }
    });

    tasks.forEach(t => {
      const stLow = String(t.status_title || '').toLowerCase();
      const isDone = stLow.includes('complete') || Number(t.completion_percentage) === 100;
      const isStarted = stLow.includes('progress');
      const startD = t.start_date ? String(t.start_date).substring(0, 10) : null;
      const dueD = t.due_date ? String(t.due_date).substring(0, 10) : null;
      const createdD = t.created_at ? String(t.created_at).substring(0, 10) : null;
      const updatedD = t.updated_at ? String(t.updated_at).substring(0, 10) : null;

      const item = {
        id: t.id,
        title: t.title,
        project_title: t.project_title || '',
        assignees: t.assignees || 'Unassigned',
        status_title: t.status_title || 'Planned',
        status_color: t.status_color || 'secondary',
        priority_title: t.priority_title || 'Normal',
        start_time: t.start_time,
        end_time: t.end_time,
        start_date: startD,
        due_date: dueD
      };

      if (isDone) {
        const doneDate = timelineDoneDate[t.id] || updatedD || dueD || createdD;
        const b = ensureDay(doneDate);
        if (b) pushUnique(b.done, item);
      } else if (isStarted) {
        const startedDate = timelineStartedDate[t.id] || startD || updatedD || createdD;
        const b = ensureDay(startedDate);
        if (b) pushUnique(b.started, item);
      } else {
        const plannedDate = startD || dueD || createdD;
        const b = ensureDay(plannedDate);
        if (b) pushUnique(b.planned, item);
      }

      // If a task explicitly started on a date different from its done date, also show it as started on start_date
      if (isDone && startD && startD !== (timelineDoneDate[t.id] || updatedD)) {
        const sb = ensureDay(startD);
        if (sb) pushUnique(sb.started, item);
      }
    });

    meetings.forEach(m => {
      const mDate = String(m.start_date_time || '').substring(0, 10);
      const b = ensureDay(mDate);
      if (b) {
        b.meetings.push({
          id: m.id,
          title: m.title,
          start_time: String(m.start_date_time || '').substring(11, 16),
          end_time: String(m.end_date_time || '').substring(11, 16),
          workspace_title: m.workspace_title || '',
          participants: m.participants || 'Team'
        });
      }
    });

    activities.forEach(a => {
      const aDate = String(a.created_at || '').substring(0, 10);
      const b = ensureDay(aDate);
      if (b) {
        b.activities.push({
          id: a.id,
          type: a.type,
          type_id: a.type_id,
          activity: a.activity,
          actor_name: a.actor_name || 'Team Member',
          message: a.message || `${a.actor_name || 'User'} ${a.activity} ${a.type}`,
          time: String(a.created_at || '').substring(11, 16)
        });
      }
    });

    res.json({
      error: false,
      month,
      days
    });
  } catch (err) {
    console.error('Calendar activity error:', err);
    res.status(500).json({ error: true, message: err.message });
  }
});

// ==========================================
// 3C. WEEKLY & MONTHLY TEAM WORKLOAD & ALIGNMENT REPORT
// ==========================================
app.get('/api/reports/workload', authMiddleware, async (req, res) => {
  try {
    const period = req.query.period === 'monthly' ? 'monthly' : 'weekly';
    const workspaceId = req.query.workspace_id && req.query.workspace_id !== 'all' ? Number(req.query.workspace_id) : null;
    const isAdmin = req.user.isAdminOrHasAllDataAccess;
    const uidNum = Number(req.user.id);
    const heldWsIds = await getHeldWorkspaceIds();
    const heldCsv = heldWsIds.length ? heldWsIds.join(',') : null;

    // Compute exact date range for selected Week (Mon-Sun) or Month (1st-Last)
    let startDate, endDate, periodLabel;
    if (period === 'monthly') {
      const mStr = (req.query.month && /^\d{4}-\d{2}$/.test(req.query.month))
        ? req.query.month
        : getLocalDateStr().substring(0, 7);
      const [yr, mo] = mStr.split('-').map(Number);
      const lastDay = new Date(yr, mo, 0).getDate();
      startDate = `${mStr}-01`;
      endDate = `${mStr}-${String(lastDay).padStart(2, '0')}`;
      periodLabel = new Date(yr, mo - 1, 1).toLocaleDateString('en-GB', { month: 'long', year: 'numeric' });
    } else {
      const refStr = (req.query.date && /^\d{4}-\d{2}-\d{2}$/.test(req.query.date))
        ? req.query.date
        : getLocalDateStr();
      const refDt = new Date(refStr + 'T12:00:00');
      const dow = (refDt.getDay() + 6) % 7; // Monday = 0
      const monday = new Date(refDt);
      monday.setDate(refDt.getDate() - dow);
      const sunday = new Date(monday);
      sunday.setDate(monday.getDate() + 6);
      startDate = getLocalDateStr(monday);
      endDate = getLocalDateStr(sunday);
      const fmt = d => d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short' });
      periodLabel = `${fmt(monday)} – ${fmt(sunday)} ${sunday.getFullYear()}`;
    }

    const todayStr = getLocalDateStr();

    // 1. Fetch active team members in scope
    const userClauses = ['u.status = 1'];
    const userParams = [];
    if (workspaceId) {
      userClauses.push('u.id IN (SELECT user_id FROM user_workspace WHERE workspace_id = ?)');
      userParams.push(workspaceId);
    }
    if (!isAdmin) {
      userClauses.push(`(u.id = ${uidNum} OR u.id IN (SELECT pu_co.user_id FROM project_user pu_co WHERE pu_co.project_id IN (SELECT project_id FROM project_user WHERE user_id = ${uidNum})))`);
    }

    const [
      [users],
      [tasks],
      [timeEntries],
      [meetings]
    ] = await Promise.all([
      pool.query(`
        SELECT u.id, u.first_name, u.last_name, u.email,
               GROUP_CONCAT(DISTINCT r.name SEPARATOR ', ') AS role_name,
               (SELECT COUNT(DISTINCT pu.project_id) FROM project_user pu JOIN projects p2 ON p2.id = pu.project_id WHERE pu.user_id = u.id ${workspaceId ? 'AND p2.workspace_id = ' + workspaceId : ''}) AS active_projects
        FROM users u
        LEFT JOIN model_has_roles mhr ON mhr.model_id = u.id AND (mhr.model_type = 'App\\\\Models\\\\User' OR mhr.model_type LIKE '%User')
        LEFT JOIN roles r ON r.id = mhr.role_id
        WHERE ${userClauses.join(' AND ')}
        GROUP BY u.id
        ORDER BY u.first_name ASC
      `, userParams),

      pool.query(`
        SELECT
          t.id, t.title, t.project_id, p.title AS project_title,
          t.start_date, t.due_date, t.created_at, t.updated_at, t.completion_percentage,
          s.title AS status_title, s.color AS status_color,
          pr.title AS priority_title, pr.color AS priority_color,
          tu.user_id AS assignee_id
        FROM tasks t
        JOIN task_user tu ON tu.task_id = t.id
        LEFT JOIN projects p ON p.id = t.project_id
        LEFT JOIN statuses s ON s.id = t.status_id
        LEFT JOIN priorities pr ON pr.id = t.priority_id
        WHERE (
          (t.start_date BETWEEN ? AND ?)
          OR (t.due_date BETWEEN ? AND ?)
          OR (DATE(t.created_at) BETWEEN ? AND ?)
          OR (DATE(t.updated_at) BETWEEN ? AND ?)
          OR (t.due_date IS NOT NULL AND t.due_date < ? AND (LOWER(s.title) NOT LIKE '%complete%' OR s.id IS NULL) AND COALESCE(t.completion_percentage, 0) < 100)
          OR (t.start_date IS NULL AND t.due_date IS NULL AND (LOWER(s.title) NOT LIKE '%complete%' OR s.id IS NULL))
        )
        ${heldCsv ? `AND t.workspace_id NOT IN (${heldCsv})` : ''}
        ${workspaceId ? 'AND t.workspace_id = ?' : ''}
        ORDER BY t.id DESC
      `, workspaceId
        ? [startDate, endDate, startDate, endDate, startDate, endDate, startDate, endDate, todayStr, workspaceId]
        : [startDate, endDate, startDate, endDate, startDate, endDate, startDate, endDate, todayStr]
      ),

      pool.query(`
        SELECT tte.user_id, tte.task_id, tte.entry_date, tte.start_time, tte.end_time
        FROM task_time_entries tte
        WHERE tte.entry_date BETWEEN ? AND ?
          ${workspaceId ? 'AND tte.workspace_id = ?' : ''}
      `, workspaceId ? [startDate, endDate, workspaceId] : [startDate, endDate]),

      pool.query(`
        SELECT m.id, m.title, m.start_date_time, mu.user_id
        FROM meetings m
        JOIN meeting_user mu ON mu.meeting_id = m.id
        WHERE DATE(m.start_date_time) BETWEEN ? AND ?
          ${workspaceId ? 'AND m.workspace_id = ?' : ''}
      `, workspaceId ? [startDate, endDate, workspaceId] : [startDate, endDate])
    ]);

    const govStore = await getMeetingGovernanceStore();

    // Index scheduled hours per user
    const hoursMap = {};
    timeEntries.forEach(te => {
      const uid = Number(String(te.user_id || '').replace(/^u_/, ''));
      if (!uid || !te.start_time || !te.end_time) return;
      const [sh, sm] = String(te.start_time).split(':').map(Number);
      const [eh, em] = String(te.end_time).split(':').map(Number);
      const mins = (eh * 60 + (em || 0)) - (sh * 60 + (sm || 0));
      if (mins > 0) hoursMap[uid] = (hoursMap[uid] || 0) + (mins / 60);
    });

    // Index meeting attendance per user
    const meetStatsMap = {};
    meetings.forEach(m => {
      const uid = Number(m.user_id);
      if (!meetStatsMap[uid]) meetStatsMap[uid] = { invited: 0, attended: 0, evaluated: 0 };
      meetStatsMap[uid].invited++;
      const st = govStore.records[m.id]?.attendance?.[uid]?.status || 'pending';
      if (st !== 'pending') {
        meetStatsMap[uid].evaluated++;
        if (st === 'present' || st === 'late') meetStatsMap[uid].attended++;
      }
    });

    // Index tasks per user
    const tasksByUser = {};
    tasks.forEach(t => {
      const uid = Number(t.assignee_id);
      if (!tasksByUser[uid]) tasksByUser[uid] = [];
      if (!tasksByUser[uid].some(x => x.id === t.id)) tasksByUser[uid].push(t);
    });

    let totalTasksAll = 0;
    let totalDoneAll = 0;
    let totalOverdueAll = 0;
    let totalHoursAll = 0;
    let overloadedCount = 0;
    let availableCount = 0;
    let alignedCount = 0;

    const members = users.map(u => {
      const uid = Number(u.id);
      const uTasks = tasksByUser[uid] || [];
      let completed = 0;
      let inProgress = 0;
      let planned = 0;
      let overdue = 0;
      let highPriorityOpen = 0;

      const taskSummaries = uTasks.map(t => {
        const stLow = String(t.status_title || '').toLowerCase();
        const isDone = stLow.includes('complete') || Number(t.completion_percentage) === 100;
        const isProg = stLow.includes('progress');
        const dueD = t.due_date ? String(t.due_date).substring(0, 10) : null;
        const isOverdue = Boolean(!isDone && dueD && dueD < todayStr);

        if (isDone) completed++;
        else if (isProg) inProgress++;
        else planned++;
        if (isOverdue) overdue++;
        if (!isDone && String(t.priority_title || '').toLowerCase() === 'high') highPriorityOpen++;

        return {
          id: t.id,
          title: t.title,
          project_title: t.project_title || 'General',
          status_title: t.status_title || 'Planned',
          status_color: t.status_color || 'secondary',
          priority_title: t.priority_title || 'Normal',
          due_date: dueD,
          is_done: isDone,
          is_overdue: isOverdue
        };
      });

      const total = uTasks.length;
      const open = total - completed;
      const completionRate = total > 0 ? Math.round((completed / total) * 100) : 100;
      const scheduledHours = Number((hoursMap[uid] || 0).toFixed(1));
      const ms = meetStatsMap[uid] || { invited: 0, attended: 0, evaluated: 0 };
      const meetingRate = ms.evaluated > 0 ? Math.round((ms.attended / ms.evaluated) * 100) : null;

      // Capacity assessment
      let capacityStatus = 'Balanced';
      if (open >= 6 || overdue >= 2 || highPriorityOpen >= 3) {
        capacityStatus = 'Overloaded';
        overloadedCount++;
      } else if (open <= 1 && total <= 2) {
        capacityStatus = 'Available';
        availableCount++;
      }

      // Alignment Score (0-100):
      // Starts at 100, deducts for overdue tasks, low active progress, and missed meetings
      let score = 100;
      if (total > 0) {
        score -= Math.min(45, overdue * 18); // Overdue penalty
        if (open > 0 && inProgress === 0 && completed === 0) score -= 20; // Stalled (nothing started or done)
        if (completionRate < 40 && total >= 3) score -= 15;
      }
      if (meetingRate !== null && meetingRate < 80) {
        score -= Math.round((80 - meetingRate) * 0.35);
      }
      score = Math.max(0, Math.min(100, score));

      let alignmentStatus = 'Aligned';
      let recommendation = 'On track and aligned with team schedule.';
      if (score < 60 || overdue >= 2) {
        alignmentStatus = 'At Risk';
        recommendation = overdue > 0
          ? `${overdue} overdue task(s) — review blockers or reassign urgent items.`
          : 'Low progress on assigned workload — check in with member.';
      } else if (score < 82 || capacityStatus === 'Overloaded') {
        alignmentStatus = 'Needs Attention';
        recommendation = capacityStatus === 'Overloaded'
          ? `High open workload (${open} tasks) — consider balancing with available teammates.`
          : `${overdue > 0 ? overdue + ' overdue task — ' : ''}Monitor progress to stay on target.`;
      } else {
        alignedCount++;
        if (capacityStatus === 'Available') {
          recommendation = 'Light workload — available to take on new or redistributed tasks.';
        }
      }

      totalTasksAll += total;
      totalDoneAll += completed;
      totalOverdueAll += overdue;
      totalHoursAll += scheduledHours;

      return {
        user_id: uid,
        name: `${u.first_name} ${u.last_name || ''}`.trim(),
        email: u.email,
        role_name: u.role_name || 'Member',
        active_projects: Number(u.active_projects || 0),
        total_tasks: total,
        open_tasks: open,
        in_progress_tasks: inProgress,
        planned_tasks: planned,
        completed_tasks: completed,
        overdue_tasks: overdue,
        high_priority_open: highPriorityOpen,
        completion_rate: completionRate,
        scheduled_hours: scheduledHours,
        meetings_invited: ms.invited,
        meeting_attendance_rate: meetingRate,
        capacity_status: capacityStatus,
        alignment_score: score,
        alignment_status: alignmentStatus,
        recommendation,
        tasks: taskSummaries
      };
    });

    const avgAlignmentScore = members.length > 0
      ? Math.round(members.reduce((acc, m) => acc + m.alignment_score, 0) / members.length)
      : 100;

    res.json({
      error: false,
      period,
      startDate,
      endDate,
      periodLabel,
      kpis: {
        avgAlignmentScore,
        alignedMembers: alignedCount,
        totalMembers: members.length,
        totalTasks: totalTasksAll,
        completedTasks: totalDoneAll,
        completionRate: totalTasksAll > 0 ? Math.round((totalDoneAll / totalTasksAll) * 100) : 0,
        overdueTasks: totalOverdueAll,
        overloadedMembers: overloadedCount,
        availableMembers: availableCount,
        totalScheduledHours: Number(totalHoursAll.toFixed(1))
      },
      members
    });
  } catch (err) {
    console.error('Workload report error:', err);
    res.status(500).json({ error: true, message: err.message });
  }
});

// ==========================================
// 4. PROJECTS CRUD & DRILLDOWN ENDPOINTS
// ==========================================
app.get('/api/projects', authMiddleware, async (req, res) => {
  try {
    const { workspace_id, status_id, priority_id, search, user_id } = req.query;
    const isAdmin = req.user.isAdminOrHasAllDataAccess;
    const heldWsIds = await getHeldWorkspaceIds();

    let where = 'WHERE 1=1';
    const params = [];

    if (heldWsIds.length) {
      where += ` AND p.workspace_id NOT IN (${heldWsIds.join(',')})`;
    }
    if (workspace_id && workspace_id !== 'all') {
      where += ' AND p.workspace_id = ?';
      params.push(Number(workspace_id));
    }
    if (status_id) {
      where += ' AND p.status_id = ?';
      params.push(Number(status_id));
    }
    if (priority_id) {
      where += ' AND p.priority_id = ?';
      params.push(Number(priority_id));
    }
    if (search) {
      where += ' AND (p.title LIKE ? OR p.description LIKE ?)';
      params.push(`%${search}%`, `%${search}%`);
    }
    if (user_id) {
      where += ' AND p.id IN (SELECT project_id FROM project_user WHERE user_id = ?)';
      params.push(Number(user_id));
    }
    if (!isAdmin) {
      where += ' AND (p.id IN (SELECT project_id FROM project_user WHERE user_id = ?) OR p.created_by = ?)';
      params.push(req.user.id, req.user.id);
    }

    const todayStr = getLocalDateStr();
    const queryParams = [todayStr, todayStr, ...params];
    const [projects] = await pool.query(`
      SELECT
        p.*,
        w.title AS workspace_title,
        s.title AS status_title, s.color AS status_color,
        pr.title AS priority_title, pr.color AS priority_color,
        CONCAT(creator.first_name, ' ', creator.last_name) AS creator_name,
        (SELECT COUNT(*) FROM tasks t WHERE t.project_id = p.id) AS tasks_count,
        (SELECT COUNT(*) FROM tasks t LEFT JOIN statuses ts ON ts.id = t.status_id WHERE t.project_id = p.id AND (LOWER(ts.title) LIKE '%complete%' OR t.completion_percentage = 100)) AS completed_tasks_count,
        (SELECT COUNT(*) FROM tasks t LEFT JOIN statuses ts ON ts.id = t.status_id WHERE t.project_id = p.id AND t.due_date IS NOT NULL AND DATE(t.due_date) < ? AND (LOWER(COALESCE(ts.title, '')) NOT LIKE '%complete%') AND COALESCE(t.completion_percentage, 0) < 100) AS overdue_tasks_count,
        (SELECT COUNT(*) FROM tasks t LEFT JOIN statuses ts ON ts.id = t.status_id WHERE t.project_id = p.id AND t.due_date IS NOT NULL AND DATE(t.due_date) = ? AND (LOWER(COALESCE(ts.title, '')) NOT LIKE '%complete%') AND COALESCE(t.completion_percentage, 0) < 100) AS due_today_tasks_count,
        (SELECT COUNT(*) FROM comments c WHERE c.commentable_id = p.id AND c.commentable_type LIKE '%Project' AND c.deleted_at IS NULL) AS comments_count
      FROM projects p
      LEFT JOIN workspaces w ON w.id = p.workspace_id
      LEFT JOIN statuses s ON s.id = p.status_id
      LEFT JOIN priorities pr ON pr.id = p.priority_id
      LEFT JOIN users creator ON creator.id = p.created_by
      ${where}
      ORDER BY p.is_favorite DESC, p.id DESC
    `, queryParams);

    if (projects.length > 0) {
      const pIds = projects.map(p => p.id);
      const [
        [pUsers],
        [pClients],
        [pTags]
      ] = await Promise.all([
        pool.query(`
          SELECT pu.project_id, u.id, u.first_name, u.last_name, u.email, u.photo
          FROM project_user pu
          JOIN users u ON u.id = pu.user_id
          WHERE pu.project_id IN (?)
        `, [pIds]),
        pool.query(`
          SELECT cp.project_id, c.id, c.first_name, c.last_name, c.company, c.email
          FROM client_project cp
          JOIN clients c ON c.id = cp.client_id
          WHERE cp.project_id IN (?)
        `, [pIds]),
        pool.query(`
          SELECT pt.project_id, t.id, t.title, t.color
          FROM project_tag pt
          JOIN tags t ON t.id = pt.tag_id
          WHERE pt.project_id IN (?)
        `, [pIds])
      ]);

      const usersMap = {};
      const clientsMap = {};
      const tagsMap = {};
      pUsers.forEach(u => { (usersMap[u.project_id] = usersMap[u.project_id] || []).push(u); });
      pClients.forEach(c => { (clientsMap[c.project_id] = clientsMap[c.project_id] || []).push(c); });
      pTags.forEach(t => { (tagsMap[t.project_id] = tagsMap[t.project_id] || []).push(t); });

      projects.forEach(p => {
        p.users = usersMap[p.id] || [];
        p.user_ids = p.users.map(u => u.id);
        p.clients = clientsMap[p.id] || [];
        p.client_ids = p.clients.map(c => c.id);
        p.tags = tagsMap[p.id] || [];
        p.tag_ids = p.tags.map(t => t.id);
      });
    }

    res.json({ error: false, projects });
  } catch (err) {
    console.error('Get projects error:', err);
    res.status(500).json({ error: true, message: err.message });
  }
});

app.get('/api/projects/:id/details', authMiddleware, async (req, res) => {
  try {
    const projectId = Number(req.params.id);
    const [
      [milestones],
      [timelines],
      [comments]
    ] = await Promise.all([
      pool.query('SELECT * FROM milestones WHERE project_id = ? ORDER BY id DESC', [projectId]),
      pool.query("SELECT * FROM status_timelines WHERE entity_id = ? AND entity_type LIKE '%Project' ORDER BY id DESC", [projectId]),
      pool.query(`
        SELECT c.*, CONCAT(u.first_name, ' ', u.last_name) AS author_name
        FROM comments c
        LEFT JOIN users u ON u.id = c.commenter_id
        WHERE c.commentable_id = ? AND c.commentable_type LIKE '%Project' AND c.deleted_at IS NULL
        ORDER BY c.id DESC
      `, [projectId])
    ]);
    res.json({ error: false, milestones, timelines, comments });
  } catch (err) {
    res.status(500).json({ error: true, message: err.message });
  }
});

app.post('/api/projects/:id/favorite', authMiddleware, async (req, res) => {
  try {
    const projectId = Number(req.params.id);
    const [rows] = await pool.query('SELECT is_favorite FROM projects WHERE id = ?', [projectId]);
    if (!rows.length) return res.status(404).json({ error: true, message: 'Project not found' });
    const nextVal = rows[0].is_favorite ? 0 : 1;
    await pool.query('UPDATE projects SET is_favorite = ? WHERE id = ?', [nextVal, projectId]);
    res.json({ error: false, is_favorite: nextVal });
  } catch (err) {
    res.status(500).json({ error: true, message: err.message });
  }
});

app.post('/api/projects', authMiddleware, async (req, res) => {
  const canCreate = req.user.isAdminOrHasAllDataAccess || req.user.permissions.includes('create_projects');
  if (!canCreate) {
    return res.status(403).json({ error: true, message: 'You do not have permission to create projects.' });
  }

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const {
      title,
      workspace_id,
      status_id,
      priority_id,
      budget,
      start_date,
      end_date,
      description,
      note,
      task_accessibility = 'assigned_users',
      client_can_discuss = 0,
      enable_tasks_time_entries = 0,
      user_ids = [],
      client_ids = [],
      tag_ids = [],
      send_email_notification = true
    } = req.body;

    if (!title || !title.trim()) {
      return res.status(400).json({ error: true, message: 'Project title is required' });
    }
    const targetWorkspaceId = Number(workspace_id || req.user.default_workspace_id || 5);
    const cleanBudget = budget !== undefined && budget !== null && String(budget).trim() !== ''
      ? String(budget).replace(/,/g, '')
      : null;

    const [insertRes] = await conn.query(`
      INSERT INTO projects
        (workspace_id, title, description, status_id, priority_id, budget, start_date, end_date,
         created_by, is_favorite, task_accessibility, note, client_can_discuss, enable_tasks_time_entries, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, NOW(), NOW())
    `, [
      targetWorkspaceId,
      title.trim(),
      description || null,
      status_id ? Number(status_id) : null,
      priority_id && Number(priority_id) !== 0 ? Number(priority_id) : null,
      cleanBudget,
      start_date || null,
      end_date || null,
      req.user.id,
      task_accessibility || 'assigned_users',
      note || null,
      client_can_discuss ? 1 : 0,
      enable_tasks_time_entries ? 1 : 0
    ]);

    const projectId = insertRes.insertId;

    const finalUserIds = Array.isArray(user_ids) ? [...new Set(user_ids.map(Number).filter(Boolean))] : [];
    if (!req.user.isAdminOrHasAllDataAccess && !finalUserIds.includes(req.user.id)) {
      finalUserIds.unshift(req.user.id);
    }

    if (finalUserIds.length > 0) {
      const puValues = finalUserIds.map(uid => [projectId, uid]);
      await conn.query('INSERT INTO project_user (project_id, user_id) VALUES ?', [puValues]);
    }

    const finalClientIds = Array.isArray(client_ids) ? [...new Set(client_ids.map(Number).filter(Boolean))] : [];
    if (finalClientIds.length > 0) {
      const pcValues = finalClientIds.map(cid => [projectId, cid]);
      await conn.query('INSERT INTO client_project (project_id, client_id) VALUES ?', [pcValues]);
    }

    const finalTagIds = Array.isArray(tag_ids) ? [...new Set(tag_ids.map(Number).filter(Boolean))] : [];
    if (finalTagIds.length > 0) {
      const ptValues = finalTagIds.map(tid => [projectId, tid]);
      await conn.query('INSERT INTO project_tag (project_id, tag_id) VALUES ?', [ptValues]);
    }

    if (status_id) {
      const [stRows] = await conn.query('SELECT title, color FROM statuses WHERE id = ? LIMIT 1', [status_id]);
      if (stRows.length) {
        await conn.query(`
          INSERT INTO status_timelines (entity_id, entity_type, status, previous_status, new_color, old_color, changed_at, created_at, updated_at)
          VALUES (?, 'App\\\\Models\\\\Project', ?, '-', ?, NULL, NOW(), NOW(), NOW())
        `, [projectId, stRows[0].title, stRows[0].color]);
      }
    }

    const actorName = `${req.user.first_name} ${req.user.last_name}`.trim();
    await logActivity(conn, {
      workspace_id: targetWorkspaceId,
      actor_id: req.user.id,
      type_id: projectId,
      type: 'project',
      activity: 'created',
      message: `${actorName} created project ${title.trim()}`
    });

    await conn.commit();

    // Notify & Email assigned users asynchronously
    if (finalUserIds.length > 0) {
      notifyUsersAndSendEmail({
        workspace_id: targetWorkspaceId,
        from_user_id: req.user.id,
        type: 'project',
        type_id: projectId,
        action: 'assigned',
        title: `New Project Assigned: ${title.trim()}`,
        message: `${actorName} assigned you to project "${title.trim()}".`,
        emailSubject: `📁 New Project Assigned: ${title.trim()}`,
        emailHtml: `
          <p><strong>${actorName}</strong> has assigned you to a new project:</p>
          <div style="background: #f8fafc; padding: 14px; border-left: 4px solid #2563eb; margin: 14px 0;">
            <p style="margin: 0 0 6px 0;"><strong>Project:</strong> ${title.trim()}</p>
            ${start_date ? `<p style="margin: 0 0 6px 0;"><strong>Start Date:</strong> ${start_date}</p>` : ''}
            ${end_date ? `<p style="margin: 0;"><strong>End Date:</strong> ${end_date}</p>` : ''}
          </div>
          ${description ? `<p><strong>Details:</strong> ${description}</p>` : ''}
        `,
        user_ids: finalUserIds,
        send_email: Boolean(send_email_notification)
      });
    }

    res.json({ error: false, message: 'Project created successfully', id: projectId });
  } catch (err) {
    await conn.rollback();
    console.error('Create project error:', err);
    res.status(500).json({ error: true, message: err.message });
  } finally {
    conn.release();
  }
});

app.put('/api/projects/:id', authMiddleware, async (req, res) => {
  const canEdit = req.user.isAdminOrHasAllDataAccess || req.user.permissions.includes('edit_projects');
  if (!canEdit) {
    return res.status(403).json({ error: true, message: 'You do not have permission to edit projects.' });
  }

  const projectId = Number(req.params.id);
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [existingRows] = await conn.query('SELECT * FROM projects WHERE id = ? LIMIT 1', [projectId]);
    if (!existingRows.length) {
      await conn.rollback();
      return res.status(404).json({ error: true, message: 'Project not found' });
    }
    const existing = existingRows[0];

    const {
      title,
      workspace_id,
      status_id,
      priority_id,
      budget,
      start_date,
      end_date,
      description,
      note,
      task_accessibility,
      client_can_discuss,
      enable_tasks_time_entries,
      user_ids,
      client_ids,
      tag_ids
    } = req.body;

    const newStatusId = status_id !== undefined ? Number(status_id) : existing.status_id;
    const cleanBudget = budget !== undefined
      ? (budget !== null && String(budget).trim() !== '' ? String(budget).replace(/,/g, '') : null)
      : existing.budget;

    if (newStatusId && newStatusId !== existing.status_id) {
      const [[oldSt], [newSt]] = await Promise.all([
        conn.query('SELECT title, color FROM statuses WHERE id = ? LIMIT 1', [existing.status_id]),
        conn.query('SELECT title, color FROM statuses WHERE id = ? LIMIT 1', [newStatusId])
      ]);
      if (newSt.length) {
        await conn.query(`
          INSERT INTO status_timelines (entity_id, entity_type, status, previous_status, new_color, old_color, changed_at, created_at, updated_at)
          VALUES (?, 'App\\\\Models\\\\Project', ?, ?, ?, ?, NOW(), NOW(), NOW())
        `, [
          projectId,
          newSt[0].title,
          oldSt.length ? oldSt[0].title : '-',
          newSt[0].color,
          oldSt.length ? oldSt[0].color : null
        ]);
      }
    }

    await conn.query(`
      UPDATE projects
      SET workspace_id = ?, title = ?, description = ?, status_id = ?, priority_id = ?,
          budget = ?, start_date = ?, end_date = ?, task_accessibility = ?, note = ?,
          client_can_discuss = ?, enable_tasks_time_entries = ?, updated_at = NOW()
      WHERE id = ?
    `, [
      workspace_id ? Number(workspace_id) : existing.workspace_id,
      title !== undefined ? title.trim() : existing.title,
      description !== undefined ? (description || null) : existing.description,
      newStatusId,
      priority_id !== undefined ? (priority_id && Number(priority_id) !== 0 ? Number(priority_id) : null) : existing.priority_id,
      cleanBudget,
      start_date !== undefined ? (start_date || null) : existing.start_date,
      end_date !== undefined ? (end_date || null) : existing.end_date,
      task_accessibility || existing.task_accessibility || 'assigned_users',
      note !== undefined ? (note || null) : existing.note,
      client_can_discuss !== undefined ? (client_can_discuss ? 1 : 0) : existing.client_can_discuss,
      enable_tasks_time_entries !== undefined ? (enable_tasks_time_entries ? 1 : 0) : existing.enable_tasks_time_entries,
      projectId
    ]);

    if (Array.isArray(user_ids)) {
      const [oldUsers] = await conn.query('SELECT user_id FROM project_user WHERE project_id = ?', [projectId]);
      const oldUserIds = oldUsers.map(u => Number(u.user_id));
      await conn.query('DELETE FROM project_user WHERE project_id = ?', [projectId]);
      const finalUserIds = [...new Set(user_ids.map(Number).filter(Boolean))];
      if (finalUserIds.length > 0) {
        await conn.query('INSERT INTO project_user (project_id, user_id) VALUES ?', [finalUserIds.map(uid => [projectId, uid])]);
      }
      const newlyAdded = finalUserIds.filter(uid => !oldUserIds.includes(uid));
      if (newlyAdded.length > 0) {
        const actorName = `${req.user.first_name} ${req.user.last_name}`.trim();
        const projTitle = title || existing.title;
        notifyUsersAndSendEmail({
          workspace_id: workspace_id ? Number(workspace_id) : existing.workspace_id,
          from_user_id: req.user.id,
          type: 'project',
          type_id: projectId,
          action: 'assigned',
          title: `New Project Assigned: ${projTitle}`,
          message: `${actorName} assigned you to project "${projTitle}" (#${projectId}).`,
          emailSubject: `📁 Added to Project: ${projTitle}`,
          emailHtml: `<p><strong>${actorName}</strong> added you to project <strong>${projTitle}</strong> (#${projectId}).</p>`,
          user_ids: newlyAdded,
          send_email: true
        });
      }
    }

    if (Array.isArray(client_ids)) {
      await conn.query('DELETE FROM client_project WHERE project_id = ?', [projectId]);
      const finalClientIds = [...new Set(client_ids.map(Number).filter(Boolean))];
      if (finalClientIds.length > 0) {
        await conn.query('INSERT INTO client_project (project_id, client_id) VALUES ?', [finalClientIds.map(cid => [projectId, cid])]);
      }
    }

    if (Array.isArray(tag_ids)) {
      await conn.query('DELETE FROM project_tag WHERE project_id = ?', [projectId]);
      const finalTagIds = [...new Set(tag_ids.map(Number).filter(Boolean))];
      if (finalTagIds.length > 0) {
        await conn.query('INSERT INTO project_tag (project_id, tag_id) VALUES ?', [finalTagIds.map(tid => [projectId, tid])]);
      }
    }

    const actorName = `${req.user.first_name} ${req.user.last_name}`.trim();
    await logActivity(conn, {
      workspace_id: workspace_id ? Number(workspace_id) : existing.workspace_id,
      actor_id: req.user.id,
      type_id: projectId,
      type: 'project',
      activity: 'updated',
      message: `${actorName} updated project ${title || existing.title}`
    });

    await conn.commit();
    res.json({ error: false, message: 'Project updated successfully' });
  } catch (err) {
    console.error('[DB Transaction Error]:', err);
    await conn.rollback();
    res.status(500).json({ error: true, message: err.message });
  } finally {
    conn.release();
  }
});

app.post('/api/projects/:id/duplicate', authMiddleware, async (req, res) => {
  const projectId = Number(req.params.id);
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [pRows] = await conn.query('SELECT * FROM projects WHERE id = ?', [projectId]);
    if (!pRows.length) {
      await conn.rollback();
      return res.status(404).json({ error: true, message: 'Project not found' });
    }
    const orig = pRows[0];
    const newTitle = req.body.title || `${orig.title} (Copy)`;

    const [ins] = await conn.query(`
      INSERT INTO projects
        (workspace_id, title, description, status_id, priority_id, budget, start_date, end_date,
         created_by, is_favorite, task_accessibility, note, client_can_discuss, enable_tasks_time_entries, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, NOW(), NOW())
    `, [
      orig.workspace_id, newTitle, orig.description, orig.status_id, orig.priority_id,
      orig.budget, orig.start_date, orig.end_date, req.user.id, orig.task_accessibility,
      orig.note, orig.client_can_discuss, orig.enable_tasks_time_entries
    ]);
    const newProjId = ins.insertId;

    const [pUsers] = await conn.query('SELECT user_id FROM project_user WHERE project_id = ?', [projectId]);
    if (pUsers.length > 0) {
      await conn.query('INSERT INTO project_user (project_id, user_id) VALUES ?', [pUsers.map(u => [newProjId, u.user_id])]);
    }

    const [pTags] = await conn.query('SELECT tag_id FROM project_tag WHERE project_id = ?', [projectId]);
    if (pTags.length > 0) {
      await conn.query('INSERT INTO project_tag (project_id, tag_id) VALUES ?', [pTags.map(t => [newProjId, t.tag_id])]);
    }

    await conn.commit();
    res.json({ error: false, message: 'Project duplicated successfully', id: newProjId });
  } catch (err) {
    console.error('[DB Transaction Error]:', err);
    await conn.rollback();
    res.status(500).json({ error: true, message: err.message });
  } finally {
    conn.release();
  }
});

app.delete('/api/projects/:id', authMiddleware, async (req, res) => {
  const canDelete = req.user.isAdminOrHasAllDataAccess || req.user.permissions.includes('delete_projects');
  if (!canDelete) {
    return res.status(403).json({ error: true, message: 'You do not have permission to delete projects.' });
  }

  const projectId = Number(req.params.id);
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [existing] = await conn.query('SELECT title, workspace_id FROM projects WHERE id = ? LIMIT 1', [projectId]);
    if (!existing.length) {
      await conn.rollback();
      return res.status(404).json({ error: true, message: 'Project not found' });
    }

    await conn.query('DELETE FROM project_user WHERE project_id = ?', [projectId]);
    await conn.query('DELETE FROM client_project WHERE project_id = ?', [projectId]);
    await conn.query('DELETE FROM project_tag WHERE project_id = ?', [projectId]);
    await conn.query('DELETE FROM task_user WHERE task_id IN (SELECT id FROM tasks WHERE project_id = ?)', [projectId]);
    await conn.query('DELETE FROM tasks WHERE project_id = ?', [projectId]);
    await conn.query('DELETE FROM projects WHERE id = ?', [projectId]);

    const actorName = `${req.user.first_name} ${req.user.last_name}`.trim();
    await logActivity(conn, {
      workspace_id: existing[0].workspace_id,
      actor_id: req.user.id,
      type_id: projectId,
      type: 'project',
      activity: 'deleted',
      message: `${actorName} deleted project ${existing[0].title}`
    });

    await conn.commit();
    res.json({ error: false, message: 'Project deleted successfully' });
  } catch (err) {
    console.error('[DB Transaction Error]:', err);
    await conn.rollback();
    res.status(500).json({ error: true, message: err.message });
  } finally {
    conn.release();
  }
});

// ==========================================
// 5. TASKS CRUD (WITH TIME-SLOTS, RECURRING & REMINDERS)
// ==========================================
app.get('/api/tasks', authMiddleware, async (req, res) => {
  try {
    const { workspace_id, project_id, status_id, priority_id, user_id, search } = req.query;
    const isAdmin = req.user.isAdminOrHasAllDataAccess;
    const heldWsIds = await getHeldWorkspaceIds();

    let where = 'WHERE 1=1';
    const params = [];

    if (heldWsIds.length) {
      where += ` AND t.workspace_id NOT IN (${heldWsIds.join(',')})`;
    }
    if (workspace_id && workspace_id !== 'all') {
      where += ' AND t.workspace_id = ?';
      params.push(Number(workspace_id));
    }
    if (project_id) {
      where += ' AND t.project_id = ?';
      params.push(Number(project_id));
    }
    if (status_id) {
      where += ' AND t.status_id = ?';
      params.push(Number(status_id));
    }
    if (priority_id) {
      where += ' AND t.priority_id = ?';
      params.push(Number(priority_id));
    }
    if (user_id) {
      where += ' AND t.id IN (SELECT task_id FROM task_user WHERE user_id = ?)';
      params.push(Number(user_id));
    }
    if (search) {
      where += ' AND (t.title LIKE ? OR t.description LIKE ? OR p.title LIKE ?)';
      params.push(`%${search}%`, `%${search}%`, `%${search}%`);
    }
    if (!isAdmin) {
      where += ' AND (t.id IN (SELECT task_id FROM task_user WHERE user_id = ?) OR t.created_by = ? OR t.project_id IN (SELECT project_id FROM project_user WHERE user_id = ?))';
      params.push(req.user.id, req.user.id, req.user.id);
    }

    const [tasks] = await pool.query(`
      SELECT
        t.*,
        p.title AS project_title,
        w.title AS workspace_title,
        s.title AS status_title, s.color AS status_color,
        pr.title AS priority_title, pr.color AS priority_color,
        CONCAT(creator.first_name, ' ', creator.last_name) AS creator_name,
        (SELECT tte.start_time FROM task_time_entries tte WHERE tte.task_id = t.id ORDER BY tte.id DESC LIMIT 1) AS start_time,
        (SELECT tte.end_time FROM task_time_entries tte WHERE tte.task_id = t.id ORDER BY tte.id DESC LIMIT 1) AS end_time,
        (SELECT COUNT(*) > 0 FROM recurring_tasks rt WHERE rt.task_id = t.id) AS is_recurring,
        (SELECT rt.frequency FROM recurring_tasks rt WHERE rt.task_id = t.id ORDER BY rt.id DESC LIMIT 1) AS recurring_frequency,
        (SELECT rt.number_of_occurrences FROM recurring_tasks rt WHERE rt.task_id = t.id ORDER BY rt.id DESC LIMIT 1) AS recurring_occurrences,
        (SELECT rem.is_active FROM reminders rem WHERE rem.remindable_id = t.id AND rem.remindable_type LIKE '%Task' ORDER BY rem.id DESC LIMIT 1) AS has_reminder,
        (SELECT rem.frequency_type FROM reminders rem WHERE rem.remindable_id = t.id AND rem.remindable_type LIKE '%Task' ORDER BY rem.id DESC LIMIT 1) AS reminder_frequency,
        (SELECT rem.time_of_day FROM reminders rem WHERE rem.remindable_id = t.id AND rem.remindable_type LIKE '%Task' ORDER BY rem.id DESC LIMIT 1) AS reminder_time,
        (SELECT COUNT(*) FROM comments c WHERE c.commentable_id = t.id AND c.commentable_type LIKE '%Task' AND c.deleted_at IS NULL) AS comments_count,
        (SELECT COUNT(*) FROM tasks st WHERE st.parent_id = t.id) AS subtasks_count,
        (SELECT COUNT(*) FROM tasks st LEFT JOIN statuses sts ON sts.id = st.status_id WHERE st.parent_id = t.id AND (LOWER(sts.title) LIKE '%complete%' OR st.completion_percentage = 100)) AS completed_subtasks_count,
        (SELECT pt.title FROM tasks pt WHERE pt.id = t.parent_id LIMIT 1) AS parent_task_title
      FROM tasks t
      LEFT JOIN projects p ON p.id = t.project_id
      LEFT JOIN workspaces w ON w.id = t.workspace_id
      LEFT JOIN statuses s ON s.id = t.status_id
      LEFT JOIN priorities pr ON pr.id = t.priority_id
      LEFT JOIN users creator ON creator.id = t.created_by
      ${where}
      ORDER BY t.id DESC
    `, params);

    if (tasks.length > 0) {
      const tIds = tasks.map(t => t.id);
      const [tUsers] = await pool.query(`
        SELECT tu.task_id, u.id, u.first_name, u.last_name, u.email, u.photo
        FROM task_user tu
        JOIN users u ON u.id = tu.user_id
        WHERE tu.task_id IN (?)
      `, [tIds]);

      const usersMap = {};
      tUsers.forEach(u => { (usersMap[u.task_id] = usersMap[u.task_id] || []).push(u); });
      tasks.forEach(t => {
        t.users = usersMap[t.id] || [];
        t.user_ids = t.users.map(u => u.id);
      });
    }

    res.json({ error: false, tasks });
  } catch (err) {
    console.error('Get tasks error:', err);
    res.status(500).json({ error: true, message: err.message });
  }
});

// Single Task Detailed View (Subtasks, Status History Timeline, Time Entries & Comments)
app.get('/api/tasks/:id/details', authMiddleware, async (req, res) => {
  try {
    const taskId = Number(req.params.id);
    const [
      [subtasks],
      [timelines],
      [comments],
      [timeEntries]
    ] = await Promise.all([
      pool.query(`
        SELECT
          st.*,
          s.title AS status_title, s.color AS status_color,
          pr.title AS priority_title, pr.color AS priority_color,
          (SELECT GROUP_CONCAT(CONCAT(u.first_name, ' ', u.last_name) SEPARATOR ', ')
           FROM task_user tu JOIN users u ON u.id = tu.user_id WHERE tu.task_id = st.id) AS assignees,
          (SELECT GROUP_CONCAT(tu.user_id SEPARATOR ',')
           FROM task_user tu WHERE tu.task_id = st.id) AS assignee_ids
        FROM tasks st
        LEFT JOIN statuses s ON s.id = st.status_id
        LEFT JOIN priorities pr ON pr.id = st.priority_id
        WHERE st.parent_id = ?
        ORDER BY st.id ASC
      `, [taskId]),
      pool.query("SELECT * FROM status_timelines WHERE entity_id = ? AND entity_type LIKE '%Task' ORDER BY id DESC", [taskId]),
      pool.query(`
        SELECT c.*, CONCAT(u.first_name, ' ', u.last_name) AS author_name
        FROM comments c
        LEFT JOIN users u ON u.id = c.commenter_id
        WHERE c.commentable_id = ? AND c.commentable_type LIKE '%Task' AND c.deleted_at IS NULL
        ORDER BY c.id ASC
      `, [taskId]),
      pool.query('SELECT * FROM task_time_entries WHERE task_id = ? ORDER BY id DESC', [taskId])
    ]);

    res.json({ error: false, subtasks, timelines, comments, timeEntries });
  } catch (err) {
    res.status(500).json({ error: true, message: err.message });
  }
});

app.post('/api/tasks', authMiddleware, async (req, res) => {
  const {
    title,
    project_id,
    parent_id = null,
    status_id,
    priority_id,
    start_date,
    due_date,
    start_time,
    end_time,
    description,
    note,
    billing_type = 'none',
    client_can_discuss = 0,
    completion_percentage = 0,
    user_ids = [],
    is_recurring = false,
    recurring_frequency = 'daily',
    recurring_occurrences = null,
    enable_reminder = false,
    reminder_frequency = 'daily',
    reminder_time = '09:00',
    send_email_notification = true
  } = req.body;

  // Allow normal users to create subtasks on tasks they are assigned to, or if they have create_tasks permission
  let canCreate = req.user.isAdminOrHasAllDataAccess || req.user.permissions.includes('create_tasks');
  if (!canCreate && parent_id) {
    const [pCheck] = await pool.query('SELECT user_id FROM task_user WHERE task_id = ? AND user_id = ?', [Number(parent_id), req.user.id]);
    if (pCheck.length > 0) canCreate = true;
  }
  if (!canCreate) {
    return res.status(403).json({ error: true, message: 'You do not have permission to create tasks.' });
  }

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    if (!title || !project_id) {
      return res.status(400).json({ error: true, message: 'Task title and project are required' });
    }

    const [projRows] = await conn.query('SELECT id, title, workspace_id FROM projects WHERE id = ? LIMIT 1', [Number(project_id)]);
    if (!projRows.length) {
      await conn.rollback();
      return res.status(404).json({ error: true, message: 'Parent project not found' });
    }
    const workspaceId = projRows[0].workspace_id;
    const projectTitle = projRows[0].title;
    const todayStr = getLocalDateStr();

    const [insertRes] = await conn.query(`
      INSERT INTO tasks
        (workspace_id, project_id, parent_id, title, description, billing_type, status_id, priority_id,
         start_date, due_date, note, client_can_discuss, created_by, completion_percentage, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), NOW())
    `, [
      workspaceId,
      Number(project_id),
      parent_id ? Number(parent_id) : null,
      title.trim(),
      description || null,
      billing_type || 'none',
      status_id ? Number(status_id) : 28,
      priority_id && Number(priority_id) !== 0 ? Number(priority_id) : null,
      start_date || todayStr,
      due_date || start_date || todayStr,
      note || null,
      client_can_discuss ? 1 : 0,
      req.user.id,
      Number(completion_percentage || 0)
    ]);

    const taskId = insertRes.insertId;
    const finalUserIds = Array.isArray(user_ids) ? [...new Set(user_ids.map(Number).filter(Boolean))] : [];
    if (finalUserIds.length > 0) {
      await conn.query('INSERT INTO task_user (task_id, user_id) VALUES ?', [finalUserIds.map(uid => [taskId, uid])]);
    }

    // 1. Time-Based Task Slot (e.g. 09:00 AM to 11:00 AM stored in task_time_entries)
    let timeSlotFormatted = '';
    if (start_time && end_time) {
      const entryDate = due_date || start_date || todayStr;
      const firstAssignee = finalUserIds[0] || req.user.id;
      await conn.query(`
        INSERT INTO task_time_entries
          (task_id, user_id, workspace_id, entry_date, is_billable, entry_type, standard_hours, start_time, end_time, description, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 'flexible', '02:00:00', ?, ?, 'Scheduled Time Slot', NOW(), NOW())
      `, [
        taskId,
        `u_${firstAssignee}`,
        workspaceId,
        entryDate,
        billing_type === 'billable' ? 1 : 0,
        start_time,
        end_time
      ]);
      timeSlotFormatted = `${formatTime12h(start_time)} – ${formatTime12h(end_time)}`;
    }

    // 2. Recurring Task Configuration (stored in recurring_tasks)
    if (is_recurring) {
      const anchorDate = start_date || todayStr;
      await conn.query(`
        INSERT INTO recurring_tasks
          (task_id, frequency, starts_from, number_of_occurrences, completed_occurrences, is_active, last_created_at, created_at, updated_at)
        VALUES (?, ?, ?, ?, 1, 1, ?, NOW(), NOW())
      `, [
        taskId,
        recurring_frequency || 'daily',
        anchorDate,
        recurring_occurrences ? Number(recurring_occurrences) : null,
        `${anchorDate} ${getLocalDateTimeStr().substring(11)}`
      ]);
    }

    // 3. Automated Reminder Configuration (stored in reminders)
    if (enable_reminder) {
      await conn.query(`
        INSERT INTO reminders
          (remindable_type, remindable_id, frequency_type, time_of_day, is_active, created_at, updated_at)
        VALUES ('App\\\\Models\\\\Task', ?, ?, ?, 1, NOW(), NOW())
      `, [
        taskId,
        reminder_frequency || 'daily',
        reminder_time || '09:00:00'
      ]);
    }

    if (status_id) {
      const [stRows] = await conn.query('SELECT title, color FROM statuses WHERE id = ? LIMIT 1', [status_id]);
      if (stRows.length) {
        await conn.query(`
          INSERT INTO status_timelines (entity_id, entity_type, status, previous_status, new_color, old_color, changed_at, created_at, updated_at)
          VALUES (?, 'App\\\\Models\\\\Task', ?, '-', ?, NULL, NOW(), NOW(), NOW())
        `, [taskId, stRows[0].title, stRows[0].color]);
      }
    }

    const actorName = `${req.user.first_name} ${req.user.last_name}`.trim();
    await logActivity(conn, {
      workspace_id: workspaceId,
      actor_id: req.user.id,
      type_id: taskId,
      type: 'task',
      parent_type_id: Number(project_id),
      parent_type: 'project',
      activity: 'created',
      message: `${actorName} created task ${title.trim()}${timeSlotFormatted ? ' (' + timeSlotFormatted + ')' : ''}`
    });

    await conn.commit();

    // Notify & Email assigned users
    if (finalUserIds.length > 0) {
      notifyUsersAndSendEmail({
        workspace_id: workspaceId,
        from_user_id: req.user.id,
        type: 'task',
        type_id: taskId,
        action: 'assigned',
        title: `New Task Assigned: ${title.trim()}`,
        message: `${actorName} assigned you to task "${title.trim()}"${timeSlotFormatted ? ' scheduled for ' + timeSlotFormatted : ''}.`,
        emailSubject: `✅ New Task Assigned: ${title.trim()}${timeSlotFormatted ? ' (' + timeSlotFormatted + ')' : ''}`,
        emailHtml: `
          <p><strong>${actorName}</strong> has assigned a new task to you:</p>
          <div style="background: #f8fafc; padding: 16px; border-left: 4px solid #2563eb; margin: 14px 0;">
            <p style="margin: 0 0 6px 0;"><strong>Task:</strong> ${title.trim()}</p>
            <p style="margin: 0 0 6px 0;"><strong>Project:</strong> ${projectTitle}</p>
            <p style="margin: 0 0 6px 0;"><strong>Date:</strong> ${due_date || start_date || todayStr}</p>
            ${timeSlotFormatted ? `<p style="margin: 0 0 6px 0; color: #2563eb;"><strong>Time Slot:</strong> ${timeSlotFormatted}</p>` : ''}
            ${is_recurring ? `<p style="margin: 0; color: #059669;"><strong>Recurring Schedule:</strong> Auto-repeats ${recurring_frequency}</p>` : ''}
          </div>
          ${description ? `<p><strong>Instructions:</strong> ${description}</p>` : ''}
        `,
        user_ids: finalUserIds,
        send_email: Boolean(send_email_notification)
      });
    }

    res.json({ error: false, message: 'Task created successfully', id: taskId });
  } catch (err) {
    await conn.rollback();
    console.error('Create task error:', err);
    res.status(500).json({ error: true, message: err.message });
  } finally {
    conn.release();
  }
});

app.put('/api/tasks/:id', authMiddleware, async (req, res) => {
  const taskId = Number(req.params.id);
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [existingRows] = await conn.query('SELECT * FROM tasks WHERE id = ? LIMIT 1', [taskId]);
    if (!existingRows.length) {
      await conn.rollback();
      return res.status(404).json({ error: true, message: 'Task not found' });
    }
    const existing = existingRows[0];
    const [assignedCheck] = await conn.query('SELECT user_id FROM task_user WHERE task_id = ?', [taskId]);
    const currentAssigneeIds = assignedCheck.map(u => Number(u.user_id));
    const isParticipant = currentAssigneeIds.includes(Number(req.user.id)) || Number(existing.created_by) === Number(req.user.id);
    const canEdit = req.user.isAdminOrHasAllDataAccess || req.user.permissions.includes('edit_tasks') || isParticipant;
    if (!canEdit) {
      await conn.rollback();
      return res.status(403).json({ error: true, message: 'You do not have permission to edit this task.' });
    }

    const {
      title,
      project_id,
      status_id,
      priority_id,
      start_date,
      due_date,
      start_time,
      end_time,
      description,
      note,
      billing_type,
      client_can_discuss,
      completion_percentage,
      user_ids,
      is_recurring,
      recurring_frequency,
      recurring_occurrences,
      enable_reminder,
      reminder_frequency,
      reminder_time
    } = req.body;

    const newStatusId = status_id !== undefined ? Number(status_id) : existing.status_id;

    if (newStatusId && newStatusId !== existing.status_id) {
      const [[oldSt], [newSt]] = await Promise.all([
        conn.query('SELECT title, color FROM statuses WHERE id = ? LIMIT 1', [existing.status_id]),
        conn.query('SELECT title, color FROM statuses WHERE id = ? LIMIT 1', [newStatusId])
      ]);
      if (newSt.length) {
        await conn.query(`
          INSERT INTO status_timelines (entity_id, entity_type, status, previous_status, new_color, old_color, changed_at, created_at, updated_at)
          VALUES (?, 'App\\\\Models\\\\Task', ?, ?, ?, ?, NOW(), NOW(), NOW())
        `, [
          taskId,
          newSt[0].title,
          oldSt.length ? oldSt[0].title : '-',
          newSt[0].color,
          oldSt.length ? oldSt[0].color : null
        ]);
      }
    }

    await conn.query(`
      UPDATE tasks
      SET project_id = ?, title = ?, description = ?, billing_type = ?, status_id = ?, priority_id = ?,
          start_date = ?, due_date = ?, note = ?, client_can_discuss = ?, completion_percentage = ?, updated_at = NOW()
      WHERE id = ?
    `, [
      project_id ? Number(project_id) : existing.project_id,
      title !== undefined ? title.trim() : existing.title,
      description !== undefined ? (description || null) : existing.description,
      billing_type || existing.billing_type || 'none',
      newStatusId,
      priority_id !== undefined ? (priority_id && Number(priority_id) !== 0 ? Number(priority_id) : null) : existing.priority_id,
      start_date !== undefined ? (start_date || null) : existing.start_date,
      due_date !== undefined ? (due_date || null) : existing.due_date,
      note !== undefined ? (note || null) : existing.note,
      client_can_discuss !== undefined ? (client_can_discuss ? 1 : 0) : existing.client_can_discuss,
      completion_percentage !== undefined ? Number(completion_percentage) : existing.completion_percentage,
      taskId
    ]);

    if (Array.isArray(user_ids)) {
      await conn.query('DELETE FROM task_user WHERE task_id = ?', [taskId]);
      const finalUserIds = [...new Set(user_ids.map(Number).filter(Boolean))];
      if (finalUserIds.length > 0) {
        await conn.query('INSERT INTO task_user (task_id, user_id) VALUES ?', [finalUserIds.map(uid => [taskId, uid])]);
      }
      const newlyAdded = finalUserIds.filter(uid => !currentAssigneeIds.includes(uid));
      if (newlyAdded.length > 0) {
        const actorName = `${req.user.first_name} ${req.user.last_name}`.trim();
        const taskTitle = title || existing.title;
        notifyUsersAndSendEmail({
          workspace_id: existing.workspace_id,
          from_user_id: req.user.id,
          type: 'task',
          type_id: taskId,
          action: 'assigned',
          title: `New Task Assigned: ${taskTitle}`,
          message: `${actorName} assigned you to task "${taskTitle}" (#${taskId}).`,
          emailSubject: `✅ New Task Assigned: ${taskTitle}`,
          emailHtml: `<p><strong>${actorName}</strong> assigned you to task <strong>${taskTitle}</strong> (#${taskId}).</p>`,
          user_ids: newlyAdded,
          send_email: true
        });
      }
    }

    // Update Time Slot if provided
    if (start_time !== undefined && end_time !== undefined) {
      await conn.query("DELETE FROM task_time_entries WHERE task_id = ? AND description LIKE '%Time Slot%'", [taskId]);
      if (start_time && end_time) {
        const entryDate = due_date || start_date || existing.due_date || new Date().toISOString().substring(0, 10);
        await conn.query(`
          INSERT INTO task_time_entries
            (task_id, user_id, workspace_id, entry_date, is_billable, entry_type, standard_hours, start_time, end_time, description, created_at, updated_at)
          VALUES (?, ?, ?, ?, 0, 'flexible', '02:00:00', ?, ?, 'Scheduled Time Slot', NOW(), NOW())
        `, [taskId, `u_${req.user.id}`, existing.workspace_id, String(entryDate).substring(0, 10), start_time, end_time]);
      }
    }

    // Update Recurring Task if provided (preserve history if updating existing rule)
    if (is_recurring !== undefined) {
      if (is_recurring) {
        const [exRec] = await conn.query('SELECT id FROM recurring_tasks WHERE task_id = ? ORDER BY id DESC LIMIT 1', [taskId]);
        const maxOcc = (recurring_occurrences && Number(recurring_occurrences) > 0) ? Number(recurring_occurrences) : null;
        if (exRec.length) {
          await conn.query(
            'UPDATE recurring_tasks SET frequency = ?, number_of_occurrences = ?, is_active = 1, updated_at = NOW() WHERE id = ?',
            [recurring_frequency || 'daily', maxOcc, exRec[0].id]
          );
        } else {
          const anchorDate = start_date || getLocalDateStr();
          await conn.query(`
            INSERT INTO recurring_tasks
              (task_id, frequency, starts_from, number_of_occurrences, completed_occurrences, is_active, last_created_at, created_at, updated_at)
            VALUES (?, ?, ?, ?, 1, 1, ?, NOW(), NOW())
          `, [taskId, recurring_frequency || 'daily', anchorDate, maxOcc, `${anchorDate} ${getLocalDateTimeStr().substring(11)}`]);
        }
      } else {
        await conn.query('DELETE FROM recurring_tasks WHERE task_id = ?', [taskId]);
      }
    }

    // Update Reminder if provided
    if (enable_reminder !== undefined) {
      await conn.query("DELETE FROM reminders WHERE remindable_id = ? AND remindable_type LIKE '%Task'", [taskId]);
      if (enable_reminder) {
        await conn.query(`
          INSERT INTO reminders
            (remindable_type, remindable_id, frequency_type, time_of_day, is_active, created_at, updated_at)
          VALUES ('App\\\\Models\\\\Task', ?, ?, ?, 1, NOW(), NOW())
        `, [taskId, reminder_frequency || 'daily', reminder_time || '09:00:00']);
      }
    }

    await conn.commit();
    res.json({ error: false, message: 'Task updated successfully' });
  } catch (err) {
    console.error('[DB Transaction Error]:', err);
    await conn.rollback();
    res.status(500).json({ error: true, message: err.message });
  } finally {
    conn.release();
  }
});

app.delete('/api/tasks/:id', authMiddleware, async (req, res) => {
  const canDelete = req.user.isAdminOrHasAllDataAccess || req.user.permissions.includes('delete_tasks');
  if (!canDelete) {
    return res.status(403).json({ error: true, message: 'You do not have permission to delete tasks.' });
  }

  const taskId = Number(req.params.id);
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    await conn.query('DELETE FROM task_user WHERE task_id = ?', [taskId]);
    await conn.query('DELETE FROM task_time_entries WHERE task_id = ?', [taskId]);
    await conn.query('DELETE FROM recurring_tasks WHERE task_id = ?', [taskId]);
    await conn.query("DELETE FROM reminders WHERE remindable_id = ? AND remindable_type LIKE '%Task'", [taskId]);
    await conn.query('DELETE FROM tasks WHERE id = ?', [taskId]);
    await conn.commit();
    res.json({ error: false, message: 'Task deleted successfully' });
  } catch (err) {
    console.error('[DB Transaction Error]:', err);
    await conn.rollback();
    res.status(500).json({ error: true, message: err.message });
  } finally {
    conn.release();
  }
});

// ==========================================
// 6. MEETINGS & AGENDAS CRUD (RECURRING, ATTENDANCE, MINUTES OF MEETING & MONTHLY REPORT)
// ==========================================
app.get('/api/meetings', authMiddleware, async (req, res) => {
  try {
    const { workspace_id, month } = req.query; // month optional e.g. '2026-11'
    const heldWsIds = await getHeldWorkspaceIds();
    let where = 'WHERE 1=1';
    const params = [];
    if (heldWsIds.length) {
      where += ` AND m.workspace_id NOT IN (${heldWsIds.join(',')})`;
    }
    if (workspace_id && workspace_id !== 'all') {
      where += ' AND m.workspace_id = ?';
      params.push(Number(workspace_id));
    }
    if (month && /^\d{4}-\d{2}$/.test(month)) {
      where += ' AND DATE_FORMAT(m.start_date_time, "%Y-%m") = ?';
      params.push(month);
    }
    if (!req.user.isAdminOrHasAllDataAccess) {
      where += ' AND (m.id IN (SELECT meeting_id FROM meeting_user WHERE user_id = ?) OR m.user_id = ?)';
      params.push(req.user.id, String(req.user.id));
    }

    const [meetings] = await pool.query(`
      SELECT
        m.*,
        w.title AS workspace_title,
        DATE(m.start_date_time) = CURDATE() AS is_today
      FROM meetings m
      LEFT JOIN workspaces w ON w.id = m.workspace_id
      ${where}
      ORDER BY m.start_date_time DESC
    `, params);

    const govStore = await getMeetingGovernanceStore();

    if (meetings.length > 0) {
      const mIds = meetings.map(m => m.id);
      const [mUsers] = await pool.query(`
        SELECT mu.meeting_id, u.id, u.first_name, u.last_name, u.email
        FROM meeting_user mu
        JOIN users u ON u.id = mu.user_id
        WHERE mu.meeting_id IN (?)
      `, [mIds]);

      const uMap = {};
      mUsers.forEach(u => { (uMap[u.meeting_id] = uMap[u.meeting_id] || []).push(u); });

      meetings.forEach(m => {
        m.users = uMap[m.id] || [];
        m.user_ids = m.users.map(u => u.id);
        const rec = govStore.records[m.id] || {};
        m.scope = rec.scope || (m.users.length <= 2 ? 'individual' : 'team');
        m.is_recurring = Boolean(rec.is_recurring);
        m.recurring_frequency = rec.recurring_frequency || null;
        m.recurring_interval = rec.recurring_interval || 1;
        m.recurring_unit = rec.recurring_unit || 'weeks';
        m.recurring_weekdays = Array.isArray(rec.recurring_weekdays) ? rec.recurring_weekdays : [];
        m.recurring_rule_id = rec.recurring_rule_id || null;
        if (m.recurring_rule_id) {
          const ruleMatch = (govStore.recurringRules || []).find(r => r.id === m.recurring_rule_id);
          if (ruleMatch) {
            m.recurring_raw_frequency = ruleMatch.frequency || null;
            if (!m.recurring_weekdays.length && Array.isArray(ruleMatch.weekdays)) {
              m.recurring_weekdays = ruleMatch.weekdays;
            }
          }
        }
        m.meeting_status = rec.status || 'scheduled';
        m.attendance = rec.attendance || {};
        m.guests = Array.isArray(rec.guests) ? rec.guests : [];
        m.guest_attendance = rec.guest_attendance || {};
        m.postponed_count = Number(rec.postponed_count || 0);
        m.postponed_history = Array.isArray(rec.postponed_history) ? rec.postponed_history : [];
        m.day_before_reminder_sent = Boolean(rec.day_before_reminder_sent);
        m.mom_discussion = rec.mom_discussion || '';
        m.mom_highlights = rec.mom_highlights || '';
        m.mom_decisions = rec.mom_decisions || '';
        m.mom_recorded_by = rec.mom_recorded_by || null;
        m.mom_updated_at = rec.mom_updated_at || null;

        // Calculate quick attendance counts (Team Members + External Guests)
        let presentCount = 0;
        let lateCount = 0;
        let absentCount = 0;
        let excusedCount = 0;
        m.users.forEach(u => {
          const st = m.attendance[u.id]?.status || 'pending';
          if (st === 'present') presentCount++;
          else if (st === 'late') lateCount++;
          else if (st === 'absent') absentCount++;
          else if (st === 'excused') excusedCount++;
        });

        let guestPresentCount = 0;
        let guestMarkedCount = 0;
        m.guests.forEach(g => {
          const gst = m.guest_attendance[g.id]?.status || 'pending';
          if (gst !== 'pending') guestMarkedCount++;
          if (gst === 'present' || gst === 'late') guestPresentCount++;
        });

        m.meeting_mode = rec.meeting_mode || 'on_location';
        m.meeting_mode_detail = rec.meeting_mode_detail || '';
        m.cancelled_reason = rec.cancelled_reason || '';
        m.cancelled_by = rec.cancelled_by || '';
        m.attendance_summary = {
          total: m.users.length,
          present: presentCount,
          late: lateCount,
          absent: absentCount,
          excused: excusedCount,
          marked: presentCount + lateCount + absentCount + excusedCount,
          guests_total: m.guests.length,
          guests_present: guestPresentCount,
          guests_marked: guestMarkedCount
        };
      });
    }

    const visibleRules = (govStore.recurringRules || []).filter(r => {
      if (workspace_id && workspace_id !== 'all' && Number(r.workspace_id) !== Number(workspace_id)) {
        return false;
      }
      if (req.user.isAdminOrHasAllDataAccess) return true;
      const uid = Number(req.user.id);
      const attendees = Array.isArray(r.user_ids) ? r.user_ids.map(Number) : [];
      return attendees.includes(uid) || Number(r.creator_id) === uid;
    });

    const calCfg = await getHolidayCalendarConfig();
    const meetingCal = calCfg.pause_recurring_meetings ? calCfg : null;
    const enrichedRules = visibleRules.map(r => {
      const nextDate = computeNextRecurringSlotDate(r, meetingCal);
      return {
        ...r,
        next_slot_date: nextDate,
        next_slot_label: `${nextDate} (${formatTime12h(r.start_time)} – ${formatTime12h(r.end_time)})`
      };
    });

    res.json({
      error: false,
      meetings,
      recurringRules: enrichedRules
    });
  } catch (err) {
    res.status(500).json({ error: true, message: err.message });
  }
});

app.post('/api/meetings', authMiddleware, async (req, res) => {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const {
      title,
      workspace_id,
      meeting_date,
      start_time,
      end_time,
      user_ids = [],
      client_ids = [],
      guests = [], // Array of { id, name, email, type: 'client'|'external' }
      scope = 'team', // 'team' | 'individual'
      meeting_mode = 'on_location', // 'on_location' | 'online' | 'on_call'
      meeting_mode_detail = '',
      is_recurring = false,
      recurring_frequency = 'weekly', // 'daily' | 'weekly' | 'biweekly' | 'monthly' | 'custom' | 'weekdays'
      recurring_interval = 1,
      recurring_unit = 'weeks', // 'days' | 'weeks' | 'months'
      recurring_weekdays = [], // e.g. [5] for Friday only, [1,3,5] for Mon/Wed/Fri
      generate_future_weeks = 4, // Auto-populate next N occurrences on the weekly calendar
      agenda_notes = '',
      send_email_notification = true,
      allow_conflict_override = false,
      confirm_break_conflict = false
    } = req.body;

    if (!title || !meeting_date || !start_time || !end_time) {
      await conn.rollback();
      return res.status(400).json({ error: true, message: 'Meeting title, date, start time, and end time are required' });
    }

    // Prevent scheduling new meetings in the past (GMT+4 / Asia/Dubai)
    const nowUaeDate = getLocalDateStr();
    const nowUaeHHMM = getLocalDateTimeStr().substring(11, 16);
    const reqStartHHMM = String(start_time).substring(0, 5);
    const reqEndHHMM = String(end_time).substring(0, 5);
    if (meeting_date < nowUaeDate || (meeting_date === nowUaeDate && reqStartHHMM < nowUaeHHMM)) {
      await conn.rollback();
      return res.status(400).json({
        error: true,
        message: `Cannot schedule a meeting in the past (Current UAE GMT+4 time is ${nowUaeDate} ${formatTime12h(nowUaeHHMM)}).`
      });
    }
    if (reqEndHHMM <= reqStartHHMM) {
      await conn.rollback();
      return res.status(400).json({ error: true, message: 'End time must be after start time.' });
    }

    const rawUserIds = Array.isArray(user_ids) ? user_ids.map(Number).filter(Boolean) : [];
    const finalUserIds = [...new Set(rawUserIds.length > 0 ? rawUserIds : [req.user.id])];

    // Enforce Prevent Double-Booking setting (when enabled and not overridden by Super Admin / Admin)
    const conflictCalCfg = await getHolidayCalendarConfig();
    if (conflictCalCfg.prevent_double_booking && !(allow_conflict_override && req.user.isStrictAdmin)) {
      const conflicts = await findScheduleConflicts({
        date: meeting_date,
        startTime: start_time,
        endTime: end_time,
        userIds: finalUserIds,
        bufferMinutes: conflictCalCfg.meeting_buffer_minutes || 0,
        viewer: req.user
      });
      if (conflicts.length > 0) {
        await conn.rollback();
        const summaryStr = conflicts.slice(0, 3).map(c => `${c.user_name} (${c.start_time}–${c.end_time}: ${c.title})`).join('; ');
        return res.status(409).json({
          error: true,
          code: 'DOUBLE_BOOKING_CONFLICT',
          conflicts,
          message: `Scheduling conflict blocked: ${summaryStr}. Click "Suggest Free Slot" or adjust attendees.`
        });
      }
    }

    // The first date is checked above; also check the later dates of a repeating meeting
    if (is_recurring) {
      const seriesBreaks = getBreakConflictResponse(await findBreakConflicts({
        slots: getUpcomingSeriesSlots({
          frequency: recurring_frequency || 'weekly',
          interval_count: recurring_interval,
          interval_unit: recurring_unit,
          weekdays: recurring_weekdays,
          start_time,
          end_time,
          starts_from: meeting_date
        }, conflictCalCfg, meeting_date),
        userIds: finalUserIds,
        calCfg: conflictCalCfg,
        viewer: req.user
      }), { calCfg: conflictCalCfg, user: req.user, confirmed: confirm_break_conflict });
      if (seriesBreaks) {
        await conn.rollback();
        return res.status(409).json(seriesBreaks);
      }
    }

    const wsId = Number(workspace_id || req.user.default_workspace_id || 5);
    const startDateTime = `${meeting_date} ${start_time}:00`;
    const endDateTime = `${meeting_date} ${end_time}:00`;

    const [ins] = await conn.query(`
      INSERT INTO meetings (workspace_id, user_id, title, start_date_time, end_date_time, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, NOW(), NOW())
    `, [wsId, String(req.user.id), title.trim(), startDateTime, endDateTime]);

    const meetingId = ins.insertId;
    if (finalUserIds.length > 0) {
      await conn.query('INSERT INTO meeting_user (meeting_id, user_id) VALUES ?', [finalUserIds.map(uid => [meetingId, uid])]);
    }

    const finalClientIds = Array.isArray(client_ids) ? [...new Set(client_ids.map(Number).filter(Boolean))] : [];
    if (finalClientIds.length > 0) {
      await conn.query('INSERT INTO client_meeting (meeting_id, client_id) VALUES ?', [finalClientIds.map(cid => [meetingId, cid])]);
    }

    // Build normalized guests list (from selected client_ids + custom external guests)
    const normalizedGuests = [];
    if (finalClientIds.length > 0) {
      const [cRows] = await conn.query('SELECT id, first_name, last_name, email, company FROM clients WHERE id IN (?)', [finalClientIds]);
      cRows.forEach(c => {
        normalizedGuests.push({
          id: `client_${c.id}`,
          client_id: c.id,
          name: `${c.first_name || ''} ${c.last_name || ''}`.trim() || c.company || 'Client Guest',
          email: c.email || '',
          company: c.company || '',
          type: 'client'
        });
      });
    }
    if (Array.isArray(guests)) {
      guests.forEach((g, idx) => {
        if (!g || (!g.name && !g.email)) return;
        const gId = g.id || `guest_${Date.now()}_${idx}`;
        if (!normalizedGuests.some(x => (x.email && g.email && x.email.toLowerCase() === g.email.toLowerCase()) || x.id === gId)) {
          normalizedGuests.push({
            id: gId,
            name: (g.name || g.email || 'Guest').trim(),
            email: (g.email || '').trim(),
            company: (g.company || 'External Guest').trim(),
            type: g.type || 'external'
          });
        }
      });
    }

    const actorName = `${req.user.first_name} ${req.user.last_name}`.trim();
    const scopeLabel = scope === 'individual' ? 'Individual 1-on-1 Meeting' : 'Team Meeting';
    await logActivity(conn, {
      workspace_id: wsId,
      actor_id: req.user.id,
      type_id: meetingId,
      type: 'meeting',
      activity: 'created',
      message: `${actorName} scheduled ${is_recurring ? `recurring (${recurring_frequency}) ` : ''}${scopeLabel} "${title.trim()}" for ${meeting_date} (${formatTime12h(start_time)} - ${formatTime12h(end_time)})`
    });

    // Save Meeting Governance & Optional Recurring Rule + Pre-Generate Upcoming Slots for the Calendar
    const govStore = await getMeetingGovernanceStore();
    let ruleId = null;

    const initialAttendance = {};
    finalUserIds.forEach(uid => {
      initialAttendance[uid] = { status: 'pending', note: '', updated_at: null };
    });
    const initialGuestAttendance = {};
    normalizedGuests.forEach(g => {
      initialGuestAttendance[g.id] = { status: 'pending', note: '', updated_at: null };
    });

    if (is_recurring) {
      ruleId = 'mrule_' + Date.now();
    }

    const modeTpl = formatMeetingModeTemplate(meeting_mode, meeting_mode_detail);

    const cleanIntervalCount = Math.max(1, Math.min(365, Number(recurring_interval) || 1));
    const cleanIntervalUnit = ['days', 'weeks', 'months'].includes(String(recurring_unit || '').toLowerCase())
      ? String(recurring_unit).toLowerCase()
      : 'weeks';
    const cleanWeekdays = normalizeWeekdays(recurring_weekdays);
    const recurringDisplayLabel = is_recurring
      ? formatRecurringLabel(recurring_frequency || 'weekly', cleanIntervalCount, cleanIntervalUnit, cleanWeekdays)
      : null;

    govStore.records[meetingId] = {
      meeting_id: meetingId,
      scope: scope === 'individual' ? 'individual' : 'team',
      meeting_mode: modeTpl.mode,
      meeting_mode_detail: modeTpl.detail,
      is_recurring: Boolean(is_recurring),
      recurring_frequency: recurringDisplayLabel,
      recurring_interval: cleanIntervalCount,
      recurring_unit: cleanIntervalUnit,
      recurring_weekdays: cleanWeekdays,
      recurring_rule_id: ruleId,
      status: 'scheduled',
      attendance: initialAttendance,
      guests: normalizedGuests,
      guest_attendance: initialGuestAttendance,
      postponed_count: 0,
      postponed_history: [],
      day_before_reminder_sent: false,
      mom_discussion: agenda_notes ? String(agenda_notes).trim() : '',
      mom_highlights: '',
      mom_decisions: '',
      mom_recorded_by: null,
      mom_updated_at: null
    };

    // If recurring (e.g. weekly/daily), pre-seed upcoming occurrences so the Weekly Calendar shows future grey upcoming slots immediately
    // Automatically skips Weekly Off-Days (e.g. Sundays) & Public Holidays (e.g. UAE National Day) when enabled in Company Calendar
    let lastSeededDate = meeting_date;
    const futureCount = is_recurring ? Math.min(Math.max(Number(generate_future_weeks) || 3, 1), 6) : 0;
    const calCfg = is_recurring ? await getHolidayCalendarConfig() : null;
    const skipOffDays = Boolean(calCfg && calCfg.pause_recurring_meetings);
    let curDateStr = meeting_date;

    for (let i = 1; i <= futureCount; i++) {
      const dt = new Date(curDateStr + 'T12:00:00Z');
      stepRecurringUtcDate(dt, recurring_frequency || 'weekly', cleanIntervalCount, cleanIntervalUnit, cleanWeekdays);

      let nextDateStr = dt.toISOString().substring(0, 10);
      if (skipOffDays) {
        if (recurring_frequency === 'weekdays') {
          let wdGuard = 0;
          while (getOffDayInfo(nextDateStr, calCfg).isOff && wdGuard < 10) {
            stepRecurringUtcDate(dt, 'weekdays', 1, 'weeks', cleanWeekdays);
            nextDateStr = dt.toISOString().substring(0, 10);
            wdGuard++;
          }
        } else {
          nextDateStr = advanceToWorkingDay(nextDateStr, calCfg);
        }
      }
      curDateStr = nextDateStr;
      lastSeededDate = nextDateStr;
      const nextStartDt = `${nextDateStr} ${start_time}:00`;
      const nextEndDt = `${nextDateStr} ${end_time}:00`;

      const [nextIns] = await conn.query(`
        INSERT INTO meetings (workspace_id, user_id, title, start_date_time, end_date_time, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, NOW(), NOW())
      `, [wsId, String(req.user.id), title.trim(), nextStartDt, nextEndDt]);
      const nextMid = nextIns.insertId;

      if (finalUserIds.length > 0) {
        await conn.query('INSERT INTO meeting_user (meeting_id, user_id) VALUES ?', [finalUserIds.map(uid => [nextMid, uid])]);
      }
      if (finalClientIds.length > 0) {
        await conn.query('INSERT INTO client_meeting (meeting_id, client_id) VALUES ?', [finalClientIds.map(cid => [nextMid, cid])]);
      }

      govStore.records[nextMid] = {
        meeting_id: nextMid,
        scope: scope === 'individual' ? 'individual' : 'team',
        meeting_mode: modeTpl.mode,
        meeting_mode_detail: modeTpl.detail,
        is_recurring: true,
        recurring_frequency: recurringDisplayLabel,
        recurring_interval: cleanIntervalCount,
        recurring_unit: cleanIntervalUnit,
        recurring_weekdays: cleanWeekdays,
        recurring_rule_id: ruleId,
        status: 'scheduled',
        attendance: JSON.parse(JSON.stringify(initialAttendance)),
        guests: JSON.parse(JSON.stringify(normalizedGuests)),
        guest_attendance: JSON.parse(JSON.stringify(initialGuestAttendance)),
        postponed_count: 0,
        postponed_history: [],
        day_before_reminder_sent: false,
        mom_discussion: agenda_notes ? String(agenda_notes).trim() : '',
        mom_highlights: '',
        mom_decisions: '',
        mom_recorded_by: null,
        mom_updated_at: null
      };
    }

    if (is_recurring && ruleId) {
      govStore.recurringRules.push({
        id: ruleId,
        parent_meeting_id: meetingId,
        title: title.trim(),
        workspace_id: wsId,
        creator_id: req.user.id,
        scope: scope === 'individual' ? 'individual' : 'team',
        meeting_mode: modeTpl.mode,
        meeting_mode_detail: modeTpl.detail,
        frequency: recurring_frequency || 'weekly',
        interval_count: cleanIntervalCount,
        interval_unit: cleanIntervalUnit,
        weekdays: cleanWeekdays,
        frequency_label: recurringDisplayLabel,
        start_time,
        end_time,
        user_ids: finalUserIds,
        guests: normalizedGuests,
        starts_from: meeting_date,
        last_generated_date: lastSeededDate,
        completed_occurrences: 1 + futureCount,
        is_active: true,
        created_at: new Date().toISOString()
      });
    }

    await conn.commit();
    await saveMeetingGovernanceStore(govStore);

    // Sync newly created meeting to Google Calendar (non-blocking if configured) & build .ics invite attachment
    const [attEmailRows] = finalUserIds.length
      ? await pool.query('SELECT email FROM users WHERE id IN (?) AND email IS NOT NULL', [finalUserIds])
      : [[]];
    const allAttendeeEmails = [
      ...attEmailRows.map(r => r.email),
      ...normalizedGuests.map(g => g.email).filter(Boolean)
    ];
    const fullMeetingDesc = [modeTpl.plainTextLine, agenda_notes || `Scheduled by ${actorName} via Task Manager`].filter(Boolean).join('\n');
    const icsInvite = buildIcsEventString({
      uid: `meeting-${meetingId}`,
      title: title.trim(),
      date: meeting_date,
      startTime: start_time,
      endTime: end_time,
      description: fullMeetingDesc,
      location: modeTpl.locationStr,
      organizerEmail: req.user.email || 'noreply@docman.ae',
      attendees: allAttendeeEmails
    });

    const gcalRecurrence = (is_recurring && recurring_frequency)
      ? buildGoogleCalendarRRule(recurring_frequency, calCfg, cleanIntervalCount, cleanIntervalUnit, cleanWeekdays)
      : null;

    syncMeetingToGoogleCalendar({
      meetingId,
      title: title.trim(),
      date: meeting_date,
      startTime: start_time,
      endTime: end_time,
      description: fullMeetingDesc,
      location: modeTpl.locationStr,
      attendeeEmails: allAttendeeEmails,
      recurrence: gcalRecurrence
    }).then(async (gRes) => {
      if (gRes && gRes.eventId) {
        const latestGov = await getMeetingGovernanceStore();
        let changed = false;
        if (latestGov.records[meetingId]) {
          latestGov.records[meetingId].google_event_id = gRes.eventId;
          latestGov.records[meetingId].google_html_link = gRes.htmlLink;
          changed = true;
        }
        if (ruleId) {
          const rObj = (latestGov.recurringRules || []).find(r => r.id === ruleId);
          if (rObj) {
            rObj.google_event_id = gRes.eventId;
            rObj.google_html_link = gRes.htmlLink;
            changed = true;
          }
        }
        if (changed) await saveMeetingGovernanceStore(latestGov);
      }
    }).catch(() => {});

    // Send In-App, WhatsApp & Branded Executive Email Invitations (with .ics calendar attachment)
    const recBadge = is_recurring ? ` (Auto-Recurring ${String(recurring_frequency).toUpperCase()})` : '';
    const emailBrand = await getEmailBranding();
    const isOnlineUrl = modeTpl.mode === 'online' && /^https?:\/\//i.test(modeTpl.detail);
    const isMapUrl = modeTpl.mode === 'on_location' && /^https?:\/\//i.test(modeTpl.detail);
    const modeDetailRow = modeTpl.detail
      ? {
          label: modeTpl.mode === 'online' ? 'Meeting Link' : (modeTpl.mode === 'on_call' ? 'Call Number' : 'Venue / Location'),
          value: isOnlineUrl
            ? `<a href="${modeTpl.detail}" target="_blank" style="color:${emailBrand.header_bg};font-weight:700;text-decoration:underline;">${modeTpl.detail}</a>`
            : (isMapUrl
              ? `<a href="${modeTpl.detail}" target="_blank" style="color:${emailBrand.header_bg};font-weight:700;text-decoration:underline;">View Location Map ↗</a>`
              : modeTpl.detail)
        }
      : null;

    const teamDetailCard = buildExecutiveDetailTable([
      { label: 'Agenda', value: title.trim(), bold: true },
      { label: 'Meeting Mode', value: modeTpl.label, bold: true },
      modeDetailRow,
      { label: 'Date', value: meeting_date, bold: true },
      { label: 'Time Slot', value: `${formatTime12h(start_time)} – ${formatTime12h(end_time)} (UAE GMT+4)`, bold: true },
      { label: 'Scope', value: `${scopeLabel}${is_recurring ? ` • Recurring (${recurring_frequency})` : ''}` },
      normalizedGuests.length ? { label: 'Invited Guests', value: normalizedGuests.map(g => g.name).join(', ') } : null,
      agenda_notes ? { label: 'Notes', value: agenda_notes } : null
    ], {
      accentColor: emailBrand.accent_color,
      headerBg: emailBrand.header_bg,
      ctaUrl: isOnlineUrl ? modeTpl.detail : (isMapUrl ? modeTpl.detail : ''),
      ctaLabel: isOnlineUrl ? 'Join Online Meeting →' : (isMapUrl ? 'Open Location Map →' : '')
    });

    if (finalUserIds.length > 0) {
      notifyUsersAndSendEmail({
        workspace_id: wsId,
        from_user_id: req.user.id,
        type: 'meeting',
        type_id: meetingId,
        action: 'assigned',
        title: `${modeTpl.icon} ${scopeLabel} (${modeTpl.shortLabel}): ${title.trim()}${recBadge}`,
        message: `${actorName} scheduled ${scopeLabel.toLowerCase()} "${title.trim()}" on ${meeting_date} (${formatTime12h(start_time)} - ${formatTime12h(end_time)}). ${modeTpl.plainTextLine}. Please attend on time.`,
        emailSubject: `[${modeTpl.shortLabel}] ${title.trim()} — ${meeting_date} (${formatTime12h(start_time)})${recBadge}`,
        emailHtml: `
          <p style="margin:0 0 8px 0;color:#4a443a;"><strong>${actorName}</strong> has scheduled a <strong>${modeTpl.label}</strong>${is_recurring ? ` (${recurring_frequency} recurring)` : ''} and requests your attendance.</p>
          ${teamDetailCard}
          <p style="margin:14px 0 0 0;font-size:12.5px;color:#6b655a;">A calendar file (<strong>invite.ics</strong>) is attached so you can add this session directly to Google Calendar, Outlook, or Apple Calendar.</p>
        `,
        icsAttachment: icsInvite,
        user_ids: finalUserIds,
        send_email: Boolean(send_email_notification)
      });
    }

    if (Boolean(send_email_notification) && normalizedGuests.length > 0) {
      const guestDetailCard = buildExecutiveDetailTable([
        { label: 'Meeting', value: title.trim(), bold: true },
        { label: 'Format', value: modeTpl.label, bold: true },
        modeDetailRow,
        { label: 'Date', value: meeting_date, bold: true },
        { label: 'Time Slot', value: `${formatTime12h(start_time)} – ${formatTime12h(end_time)} (UAE GMT+4)`, bold: true },
        agenda_notes ? { label: 'Agenda', value: agenda_notes } : null
      ], {
        accentColor: emailBrand.accent_color,
        headerBg: emailBrand.header_bg,
        ctaUrl: isOnlineUrl ? modeTpl.detail : (isMapUrl ? modeTpl.detail : ''),
        ctaLabel: isOnlineUrl ? 'Join Online Meeting →' : (isMapUrl ? 'View Location Map →' : '')
      });

      sendEmailToGuests(normalizedGuests, {
        subject: `Meeting Invitation: ${title.trim()} — ${meeting_date} (${formatTime12h(start_time)})`,
        html: `
          <p style="margin:0 0 8px 0;color:#4a443a;"><strong>${actorName}</strong> has invited you to attend the following <strong>${modeTpl.label}</strong>.</p>
          ${guestDetailCard}
          <p style="margin:14px 0 0 0;font-size:12.5px;color:#6b655a;">We look forward to speaking with you. A reminder will also be sent 24 hours prior to the session.</p>
        `
      });
    }

    res.json({
      error: false,
      message: is_recurring
        ? `Recurring (${recurring_frequency}) ${scopeLabel} scheduled (+${futureCount} upcoming slots added to calendar) & invitations sent`
        : `${scopeLabel} scheduled & invitations sent`,
      id: meetingId
    });
  } catch (err) {
    console.error('[DB Transaction Error]:', err);
    await conn.rollback();
    res.status(500).json({ error: true, message: err.message });
  } finally {
    conn.release();
  }
});

// Postpone / Reschedule a Meeting to a New Date & Time Slot (Auto-Emails Team Members & Guests)
app.put('/api/meetings/:id/postpone', authMiddleware, async (req, res) => {
  try {
    const meetingId = Number(req.params.id);
    const {
      new_date,
      new_start_time,
      new_end_time,
      reason = '',
      send_email_notification = true,
      confirm_break_conflict = false
    } = req.body;

    if (!new_date || !new_start_time || !new_end_time) {
      return res.status(400).json({ error: true, message: 'New date, start time, and end time are required to postpone a meeting' });
    }

    const [mRows] = await pool.query('SELECT * FROM meetings WHERE id = ? LIMIT 1', [meetingId]);
    if (!mRows.length) {
      return res.status(404).json({ error: true, message: 'Meeting not found' });
    }
    const mt = mRows[0];
    const oldStart = String(mt.start_date_time);
    const oldEnd = String(mt.end_date_time);

    const postponeCalCfg = await getHolidayCalendarConfig();
    const [postponeUsers] = await pool.query('SELECT user_id FROM meeting_user WHERE meeting_id = ?', [meetingId]);
    const postponeBreaks = getBreakConflictResponse(await findBreakConflicts({
      slots: [{ date: String(new_date).substring(0, 10), start_time: new_start_time, end_time: new_end_time }],
      userIds: postponeUsers.map(r => r.user_id),
      calCfg: postponeCalCfg,
      viewer: req.user
    }), { calCfg: postponeCalCfg, user: req.user, confirmed: confirm_break_conflict });
    if (postponeBreaks) return res.status(409).json(postponeBreaks);

    const newStartDt = `${new_date} ${new_start_time}:00`;
    const newEndDt = `${new_date} ${new_end_time}:00`;

    await pool.query(
      'UPDATE meetings SET start_date_time = ?, end_date_time = ?, updated_at = NOW() WHERE id = ?',
      [newStartDt, newEndDt, meetingId]
    );

    const actorName = `${req.user.first_name} ${req.user.last_name}`.trim();
    const govStore = await getMeetingGovernanceStore();
    const rec = govStore.records[meetingId] || {
      meeting_id: meetingId,
      scope: 'team',
      status: 'scheduled',
      attendance: {},
      guests: [],
      guest_attendance: {},
      postponed_count: 0,
      postponed_history: []
    };

    const historyEntry = {
      from_date_time: `${oldStart.substring(0, 10)} (${formatTime12h(oldStart.substring(11, 16))} - ${formatTime12h(oldEnd.substring(11, 16))})`,
      to_date_time: `${new_date} (${formatTime12h(new_start_time)} - ${formatTime12h(new_end_time)})`,
      reason: reason ? String(reason).trim() : 'Schedule adjustment',
      postponed_by: actorName,
      postponed_at: new Date().toISOString().replace('T', ' ').substring(0, 16)
    };

    const seriesRule = (govStore.recurringRules || []).find(r =>
      (rec.recurring_rule_id && r.id === rec.recurring_rule_id) ||
      (r.is_active && String(r.title || '').trim().toLowerCase() === String(mt.title || '').trim().toLowerCase())
    );
    const ownGoogleEventId = getOwnGoogleEventId(rec, seriesRule);
    const leaveSeriesEventId = !isDetachedOccurrence(rec) && seriesRule?.google_event_id ? seriesRule.google_event_id : null;
    if (leaveSeriesEventId) {
      rec.google_event_id = ownGoogleEventId;
      rec.google_detached_from = oldStart.substring(0, 10);
    }

    rec.status = 'postponed';
    rec.postponed_count = Number(rec.postponed_count || 0) + 1;
    rec.postponed_history = [...(Array.isArray(rec.postponed_history) ? rec.postponed_history : []), historyEntry];
    rec.day_before_reminder_sent = false; // Reset 1-day-before reminder for the new date
    govStore.records[meetingId] = rec;

    // Record original date as excluded on the recurring rule so the postponed slot isn't re-projected
    const origDateOnly = oldStart.substring(0, 10);
    if (origDateOnly && origDateOnly !== String(new_date).substring(0, 10)) {
      const matchedRule = (govStore.recurringRules || []).find(r =>
        (rec.recurring_rule_id && r.id === rec.recurring_rule_id) ||
        (r.is_active && String(r.title || '').trim().toLowerCase() === String(mt.title || '').trim().toLowerCase())
      );
      if (matchedRule) {
        matchedRule.excluded_dates = Array.isArray(matchedRule.excluded_dates) ? matchedRule.excluded_dates : [];
        if (!matchedRule.excluded_dates.includes(origDateOnly)) matchedRule.excluded_dates.push(origDateOnly);
      }
    }
    await saveMeetingGovernanceStore(govStore);

    // Gather ALL participants (meeting_user + attendance record + recurring rule + creator) so nobody is missed
    const [mUsers] = await pool.query('SELECT user_id FROM meeting_user WHERE meeting_id = ?', [meetingId]);
    const matchedRuleForNotify = (govStore.recurringRules || []).find(r =>
      (rec.recurring_rule_id && r.id === rec.recurring_rule_id) ||
      (r.is_active && String(r.title || '').trim().toLowerCase() === String(mt.title || '').trim().toLowerCase())
    );
    const attUserIds = Object.keys(rec.attendance || {}).map(Number).filter(Boolean);
    const ruleUserIds = Array.isArray(matchedRuleForNotify?.user_ids) ? matchedRuleForNotify.user_ids.map(Number).filter(Boolean) : [];
    const pIds = [...new Set([
      ...mUsers.map(u => Number(u.user_id)),
      ...attUserIds,
      ...ruleUserIds,
      Number(mt.user_id)
    ].filter(Boolean))];

    const guestsList = Array.isArray(rec.guests) ? rec.guests : [];
    const [pEmailRows] = pIds.length
      ? await pool.query('SELECT email FROM users WHERE id IN (?) AND email IS NOT NULL', [pIds])
      : [[]];
    const postponeEmails = [...pEmailRows.map(r => r.email), ...guestsList.map(g => g.email).filter(Boolean)];

    const modeTpl = formatMeetingModeTemplate(rec.meeting_mode || 'on_location', rec.meeting_mode_detail || '');
    const brandPostpone = await getEmailBranding();
    const isOnlinePost = modeTpl.mode === 'online' && /^https?:\/\//i.test(modeTpl.detail);
    const postponeDetailCard = buildExecutiveDetailTable([
      { label: 'Meeting', value: mt.title, bold: true },
      { label: 'Previous Slot', value: `<span style="color:#8c8578;text-decoration:line-through;">${historyEntry.from_date_time}</span>` },
      { label: 'New Date & Time', value: `<strong>${historyEntry.to_date_time} (UAE GMT+4)</strong>`, bold: true },
      { label: 'Meeting Mode', value: modeTpl.label },
      modeTpl.detail ? { label: modeTpl.mode === 'online' ? 'Meeting Link' : (modeTpl.mode === 'on_call' ? 'Call Number' : 'Venue'), value: modeTpl.detail } : null,
      reason ? { label: 'Reason', value: String(reason).trim() } : null
    ], {
      accentColor: brandPostpone.accent_color,
      headerBg: brandPostpone.header_bg,
      ctaUrl: isOnlinePost ? modeTpl.detail : '',
      ctaLabel: isOnlinePost ? 'Join Online Meeting →' : ''
    });

    const updatedIcs = buildIcsEventString({
      uid: `meeting-${meetingId}`,
      title: mt.title,
      date: new_date,
      startTime: new_start_time,
      endTime: new_end_time,
      description: `${modeTpl.plainTextLine}\n${rec.agenda_notes || ''}${reason ? `\nRescheduled Reason: ${reason}` : ''}`.trim(),
      location: modeTpl.locationStr,
      organizerEmail: req.user.email || 'noreply@docman.ae',
      attendees: postponeEmails
    });

    const shouldSendNotif = send_email_notification !== false && send_email_notification !== 'false';
    if (pIds.length > 0) {
      await notifyUsersAndSendEmail({
        workspace_id: mt.workspace_id,
        from_user_id: req.user.id,
        type: 'meeting',
        type_id: meetingId,
        action: 'postponed',
        title: `⏳ Meeting Postponed: ${mt.title}`,
        message: `${actorName} postponed "${mt.title}" from ${historyEntry.from_date_time} to ${new_date} (${formatTime12h(new_start_time)} – ${formatTime12h(new_end_time)}).${reason ? ` Reason: ${reason}` : ''}`,
        emailSubject: `[Meeting Rescheduled] ${mt.title} → ${new_date} (${formatTime12h(new_start_time)})`,
        emailHtml: `
          <p style="margin:0 0 8px 0;color:#4a443a;"><strong>${actorName}</strong> has postponed and rescheduled the following meeting:</p>
          ${postponeDetailCard}
          <p style="margin:14px 0 0 0;font-size:12.5px;color:#6b655a;">An updated <strong>invite.ics</strong> calendar file is attached so your calendar reflects the new time.</p>
        `,
        icsAttachment: updatedIcs,
        user_ids: pIds,
        send_email: shouldSendNotif
      });
    }
    addCronLog('POSTPONE', `Postponed "${mt.title}" (#${meetingId}) to ${new_date} ${new_start_time} — notifying ${pIds.length} team member(s) & ${guestsList.length} guest(s)`);

    // Sync the new slot to Google Calendar; a repeating meeting first leaves its series on the old date
    (leaveSeriesEventId ? removeGoogleSeriesDate(leaveSeriesEventId, oldStart.substring(0, 10)) : Promise.resolve()).then(() => syncMeetingToGoogleCalendar({
      meetingId,
      title: mt.title,
      date: new_date,
      startTime: new_start_time,
      endTime: new_end_time,
      description: `${modeTpl.plainTextLine}\n${rec.agenda_notes || ''}${reason ? `\nRescheduled Reason: ${reason}` : ''}`.trim(),
      location: modeTpl.locationStr,
      attendeeEmails: postponeEmails,
      existingEventId: ownGoogleEventId
    })).then(async (gRes) => {
      if (gRes && gRes.eventId && gRes.eventId !== ownGoogleEventId) {
        const latestGov = await getMeetingGovernanceStore();
        if (latestGov.records[meetingId]) {
          latestGov.records[meetingId].google_event_id = gRes.eventId;
          latestGov.records[meetingId].google_html_link = gRes.htmlLink;
          await saveMeetingGovernanceStore(latestGov);
        }
      }
    }).catch(() => {});

    if (shouldSendNotif && guestsList.length > 0) {
      await sendEmailToGuests(guestsList, {
        subject: `[Meeting Rescheduled] ${mt.title} → ${new_date} (${formatTime12h(new_start_time)})`,
        html: `
          <p style="margin:0 0 8px 0;color:#4a443a;"><strong>${actorName}</strong> has postponed and rescheduled your upcoming meeting:</p>
          ${postponeDetailCard}
        `
      });
    }

    res.json({
      error: false,
      message: `Meeting postponed to ${new_date} (${formatTime12h(new_start_time)} – ${formatTime12h(new_end_time)}) & ${pIds.length} attendee(s) notified`
    });
  } catch (err) {
    res.status(500).json({ error: true, message: err.message });
  }
});

// Cancel a Meeting (Marks status as 'cancelled', removes from Google Calendar, notifies all Team Members & Guests)
app.put('/api/meetings/:id/cancel', authMiddleware, async (req, res) => {
  try {
    const meetingId = Number(req.params.id);
    const {
      reason = '',
      send_email_notification = true
    } = req.body || {};

    const [mRows] = await pool.query('SELECT * FROM meetings WHERE id = ? LIMIT 1', [meetingId]);
    if (!mRows.length) {
      return res.status(404).json({ error: true, message: 'Meeting not found' });
    }
    const mt = mRows[0];
    const mtDate = String(mt.start_date_time || '').substring(0, 10);
    const mtStart = String(mt.start_date_time || '').substring(11, 16);
    const mtEnd = String(mt.end_date_time || '').substring(11, 16);
    const actorName = `${req.user.first_name || ''} ${req.user.last_name || ''}`.trim();

    const govStore = await getMeetingGovernanceStore();
    const rec = govStore.records[meetingId] || {
      meeting_id: meetingId,
      scope: 'team',
      attendance: {},
      guests: [],
      guest_attendance: {}
    };

    rec.status = 'cancelled';
    rec.cancelled_reason = String(reason || '').trim();
    rec.cancelled_by = actorName;
    rec.cancelled_at = getLocalDateTimeStr();
    govStore.records[meetingId] = rec;

    // Exclude this date from recurring rule projection so it stays cancelled on the calendar
    const matchedRule = (govStore.recurringRules || []).find(r =>
      (rec.recurring_rule_id && r.id === rec.recurring_rule_id) ||
      (r.is_active && String(r.title || '').trim().toLowerCase() === String(mt.title || '').trim().toLowerCase())
    );
    if (matchedRule && mtDate) {
      matchedRule.excluded_dates = Array.isArray(matchedRule.excluded_dates) ? matchedRule.excluded_dates : [];
      if (!matchedRule.excluded_dates.includes(mtDate)) matchedRule.excluded_dates.push(mtDate);
    }

    const googleRemoval = {
      ownEventId: getOwnGoogleEventId(rec, matchedRule),
      seriesEventId: matchedRule?.google_event_id || null,
      dateStr: mtDate,
      detached: isDetachedOccurrence(rec)
    };
    rec.google_event_id = null;
    rec.google_html_link = null;

    await saveMeetingGovernanceStore(govStore);
    const googleResult = await removeMeetingFromGoogle(googleRemoval);

    // Gather ALL participants (meeting_user + attendance + recurring rule + creator)
    const [mUsers] = await pool.query('SELECT user_id FROM meeting_user WHERE meeting_id = ?', [meetingId]);
    const attUserIds = Object.keys(rec.attendance || {}).map(Number).filter(Boolean);
    const ruleUserIds = Array.isArray(matchedRule?.user_ids) ? matchedRule.user_ids.map(Number).filter(Boolean) : [];
    const pIds = [...new Set([
      ...mUsers.map(u => Number(u.user_id)),
      ...attUserIds,
      ...ruleUserIds,
      Number(mt.user_id)
    ].filter(Boolean))];
    const guestsList = Array.isArray(rec.guests) ? rec.guests : [];

    const brandCancel = await getEmailBranding();
    const cancelDetailCard = buildExecutiveDetailTable([
      { label: 'Meeting', value: `<span style="text-decoration:line-through;color:#8c8578;">${mt.title}</span>`, bold: true },
      { label: 'Status', value: '<strong style="color:#dc2626;">Cancelled</strong>', bold: true },
      { label: 'Original Date', value: mtDate },
      { label: 'Original Time', value: `${formatTime12h(mtStart)} – ${formatTime12h(mtEnd)} (UAE GMT+4)` },
      { label: 'Cancelled By', value: actorName },
      rec.cancelled_reason ? { label: 'Reason', value: rec.cancelled_reason } : null
    ], { accentColor: '#dc2626', headerBg: brandCancel.header_bg });

    // Cancels the copy that attendees added from the invite.ics e-mail
    const [[organizer]] = await pool.query('SELECT email FROM users WHERE id = ? LIMIT 1', [Number(mt.user_id) || 0]);
    const cancelIcs = buildIcsEventString({
      uid: `meeting-${meetingId}`,
      title: mt.title,
      date: mtDate,
      startTime: mtStart,
      endTime: mtEnd,
      organizerEmail: organizer?.email || 'noreply@docman.ae',
      cancelled: true
    });

    const shouldNotify = send_email_notification !== false && send_email_notification !== 'false';
    if (pIds.length > 0) {
      await notifyUsersAndSendEmail({
        workspace_id: mt.workspace_id,
        from_user_id: req.user.id,
        type: 'meeting',
        type_id: meetingId,
        action: 'cancelled',
        title: `🚫 Meeting Cancelled: ${mt.title}`,
        message: `${actorName} cancelled the meeting "${mt.title}" scheduled for ${mtDate} (${formatTime12h(mtStart)} – ${formatTime12h(mtEnd)}).${rec.cancelled_reason ? ` Reason: ${rec.cancelled_reason}` : ''}`,
        emailSubject: `[Meeting Cancelled] ${mt.title} — ${mtDate} (${formatTime12h(mtStart)})`,
        emailHtml: `
          <p style="margin:0 0 8px 0;color:#4a443a;"><strong>${actorName}</strong> has cancelled the following scheduled meeting. No attendance is required:</p>
          ${cancelDetailCard}
        `,
        icsAttachment: cancelIcs,
        user_ids: pIds,
        send_email: shouldNotify
      });
    }

    if (shouldNotify && guestsList.length > 0) {
      await sendEmailToGuests(guestsList, {
        subject: `[Meeting Cancelled] ${mt.title} — ${mtDate} (${formatTime12h(mtStart)})`,
        html: `
          <p style="margin:0 0 8px 0;color:#4a443a;">Please note that the following meeting has been cancelled by <strong>${actorName}</strong>:</p>
          ${cancelDetailCard}
        `
      });
    }

    addCronLog('CANCEL_MEETING', `Cancelled "${mt.title}" (#${meetingId}) on ${mtDate} — notified ${pIds.length} team member(s) & ${guestsList.length} guest(s)`);
    res.json({
      error: false,
      message: `Meeting "${mt.title}" cancelled & ${pIds.length} attendee(s) notified${googleResult === 'removed' ? ', removed from Google Calendar' : ''}${googleResult === 'failed' ? '. It could not be removed from Google Calendar — see the log in Auto-Cron & Emails' : ''}`
    });
  } catch (err) {
    res.status(500).json({ error: true, message: err.message });
  }
});

// Edit Existing Meeting (add/remove attendees, update title/date/time/agenda, optional silent save or notify new/all)
app.put('/api/meetings/:id', authMiddleware, async (req, res) => {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const meetingId = Number(req.params.id);
    const [mRows] = await conn.query('SELECT * FROM meetings WHERE id = ? LIMIT 1', [meetingId]);
    if (!mRows.length) {
      await conn.rollback();
      return res.status(404).json({ error: true, message: 'Meeting not found' });
    }
    const existing = mRows[0];

    const {
      title,
      workspace_id,
      meeting_date,
      start_time,
      end_time,
      scope,
      meeting_mode,
      meeting_mode_detail,
      is_recurring,
      recurring_frequency,
      recurring_interval,
      recurring_unit,
      recurring_weekdays,
      agenda_notes,
      user_ids,
      client_ids,
      guests,
      notify_mode = 'none', // 'none' | 'new_only' | 'all'
      update_recurring_series = false,
      allow_conflict_override = false,
      confirm_break_conflict = false
    } = req.body;

    const finalTitle = (title && title.trim()) ? title.trim() : existing.title;
    const finalWsId = workspace_id ? Number(workspace_id) : existing.workspace_id;
    const origDate = String(existing.start_date_time).substring(0, 10);
    const origStart = String(existing.start_date_time).substring(11, 16);
    const origEnd = String(existing.end_date_time).substring(11, 16);
    const finalDate = meeting_date || origDate;
    const finalStart = start_time || origStart;
    const finalEnd = end_time || origEnd;
    const startDateTime = `${finalDate} ${finalStart.length === 5 ? finalStart + ':00' : finalStart}`;
    const endDateTime = `${finalDate} ${finalEnd.length === 5 ? finalEnd + ':00' : finalEnd}`;

    // Enforce Prevent Double-Booking on edits if enabled
    const editCheckUsers = Array.isArray(user_ids) ? [...new Set(user_ids.map(Number).filter(Boolean))] : [];
    const editCalCfg = await getHolidayCalendarConfig();
    if (editCalCfg.prevent_double_booking && editCheckUsers.length > 0 && !(allow_conflict_override && req.user.isStrictAdmin)) {
      const conflicts = await findScheduleConflicts({
        date: finalDate,
        startTime: finalStart,
        endTime: finalEnd,
        userIds: editCheckUsers,
        excludeMeetingId: meetingId,
        bufferMinutes: editCalCfg.meeting_buffer_minutes || 0,
        viewer: req.user
      });
      if (conflicts.length > 0) {
        await conn.rollback();
        const summaryStr = conflicts.slice(0, 3).map(c => `${c.user_name} (${c.start_time}–${c.end_time}: ${c.title})`).join('; ');
        return res.status(409).json({
          error: true,
          code: 'DOUBLE_BOOKING_CONFLICT',
          conflicts,
          message: `Scheduling conflict blocked: ${summaryStr}. Click "Suggest Free Slot" or adjust attendees.`
        });
      }
    }

    // Check the later dates too, but only when this edit changes the series' time, days or adds people
    if (is_recurring || update_recurring_series) {
      const seriesStore = await getMeetingGovernanceStore();
      const seriesRuleId = seriesStore.records[meetingId]?.recurring_rule_id;
      const currentRule = seriesStore.recurringRules.find(r =>
        (seriesRuleId && r.id === seriesRuleId) ||
        (r.is_active && String(r.title || '').trim().toLowerCase() === String(existing.title || '').trim().toLowerCase())
      );
      if (is_recurring || currentRule) {
        const appliesToSeries = !currentRule || update_recurring_series;
        const [currentUsers] = await conn.query('SELECT user_id FROM meeting_user WHERE meeting_id = ?', [meetingId]);
        const nextUsers = Array.isArray(user_ids) ? editCheckUsers : currentUsers.map(r => Number(r.user_id));
        const nextRule = {
          starts_from: finalDate,
          ...currentRule,
          ...(is_recurring ? {
            frequency: recurring_frequency || currentRule?.frequency || 'weekly',
            interval_count: recurring_interval ?? currentRule?.interval_count,
            interval_unit: recurring_unit ?? currentRule?.interval_unit,
            weekdays: recurring_weekdays ?? currentRule?.weekdays
          } : {}),
          ...(appliesToSeries ? {
            start_time: finalStart.substring(0, 5),
            end_time: finalEnd.substring(0, 5),
            user_ids: nextUsers
          } : {})
        };
        const slotKey = r => JSON.stringify([
          r.frequency || 'weekly',
          r.frequency === 'custom' ? [Number(r.interval_count) || 1, r.interval_unit || 'weeks'] : null,
          r.frequency === 'weekdays' ? normalizeWeekdays(r.weekdays) : null,
          String(r.start_time).substring(0, 5),
          String(r.end_time).substring(0, 5)
        ]);
        const ruleUsers = (currentRule?.user_ids || []).map(Number);
        const scheduleChanged = !currentRule || slotKey(currentRule) !== slotKey(nextRule);
        const usersToCheck = (nextRule.user_ids || []).map(Number).filter(id => scheduleChanged || !ruleUsers.includes(id));
        const seriesBreaks = getBreakConflictResponse(await findBreakConflicts({
          slots: getUpcomingSeriesSlots(nextRule, editCalCfg, finalDate),
          userIds: usersToCheck,
          calCfg: editCalCfg,
          viewer: req.user
        }), { calCfg: editCalCfg, user: req.user, confirmed: confirm_break_conflict });
        if (seriesBreaks) {
          await conn.rollback();
          return res.status(409).json(seriesBreaks);
        }
      }
    }

    await conn.query(
      'UPDATE meetings SET workspace_id = ?, title = ?, start_date_time = ?, end_date_time = ?, updated_at = NOW() WHERE id = ?',
      [finalWsId, finalTitle, startDateTime, endDateTime, meetingId]
    );

    // Track previous attendees so we know who is newly added
    const [prevUserRows] = await conn.query('SELECT user_id FROM meeting_user WHERE meeting_id = ?', [meetingId]);
    const prevUserIds = prevUserRows.map(r => Number(r.user_id));

    let finalUserIds = prevUserIds;
    if (Array.isArray(user_ids)) {
      finalUserIds = [...new Set(user_ids.map(Number).filter(Boolean))];
      await conn.query('DELETE FROM meeting_user WHERE meeting_id = ?', [meetingId]);
      if (finalUserIds.length > 0) {
        await conn.query('INSERT INTO meeting_user (meeting_id, user_id) VALUES ?', [finalUserIds.map(uid => [meetingId, uid])]);
      }
    }
    const newlyAddedUserIds = finalUserIds.filter(uid => !prevUserIds.includes(uid));

    if (Array.isArray(client_ids)) {
      const finalClientIds = [...new Set(client_ids.map(Number).filter(Boolean))];
      await conn.query('DELETE FROM client_meeting WHERE meeting_id = ?', [meetingId]);
      if (finalClientIds.length > 0) {
        await conn.query('INSERT INTO client_meeting (meeting_id, client_id) VALUES ?', [finalClientIds.map(cid => [meetingId, cid])]);
      }
    }

    await conn.commit();

    // Update governance record (preserving existing attendance & MoM)
    const govStore = await getMeetingGovernanceStore();
    const rec = govStore.records[meetingId] || { meeting_id: meetingId, status: 'scheduled', attendance: {} };
    const existingAtt = rec.attendance || {};
    const nextAtt = {};
    finalUserIds.forEach(uid => {
      nextAtt[uid] = existingAtt[uid] || { status: 'pending', note: '', updated_at: null };
    });

    const prevGuests = Array.isArray(rec.guests) ? rec.guests : [];
    const finalGuests = Array.isArray(guests)
      ? guests.filter(g => g && g.name && String(g.name).trim()).map((g, idx) => ({
          id: g.id || `g_${Date.now()}_${idx}`,
          name: String(g.name).trim(),
          email: g.email ? String(g.email).trim() : '',
          company: g.company ? String(g.company).trim() : '',
          type: g.type || 'guest'
        }))
      : prevGuests;

    const prevGuestIds = prevGuests.map(g => g.id);
    const newlyAddedGuests = finalGuests.filter(g => !prevGuestIds.includes(g.id));
    const existingGuestAtt = rec.guest_attendance || {};
    const nextGuestAtt = {};
    finalGuests.forEach(g => {
      nextGuestAtt[g.id] = existingGuestAtt[g.id] || { status: 'pending', note: '', updated_at: null };
    });

    const editModeTpl = formatMeetingModeTemplate(
      meeting_mode !== undefined ? meeting_mode : (rec.meeting_mode || 'on_location'),
      meeting_mode_detail !== undefined ? meeting_mode_detail : (rec.meeting_mode_detail || '')
    );

    const editRecProvided = is_recurring !== undefined;
    const editIsRec = editRecProvided ? Boolean(is_recurring) : Boolean(rec.is_recurring);
    const editCleanInterval = Math.max(1, Math.min(365, Number(recurring_interval !== undefined ? recurring_interval : rec.recurring_interval) || 1));
    const editCleanUnit = ['days', 'weeks', 'months'].includes(String(recurring_unit || rec.recurring_unit || '').toLowerCase())
      ? String(recurring_unit || rec.recurring_unit).toLowerCase()
      : 'weeks';
    const editCleanWeekdays = recurring_weekdays !== undefined
      ? normalizeWeekdays(recurring_weekdays)
      : normalizeWeekdays(rec.recurring_weekdays);
    const editRawFreq = editIsRec ? (recurring_frequency || rec.recurring_frequency || 'weekly') : null;
    const editRecDisplayLabel = editIsRec
      ? formatRecurringLabel(editRawFreq, editCleanInterval, editCleanUnit, editCleanWeekdays)
      : null;

    govStore.records[meetingId] = {
      ...rec,
      meeting_id: meetingId,
      scope: scope || rec.scope || (finalUserIds.length <= 2 ? 'individual' : 'team'),
      meeting_mode: editModeTpl.mode,
      meeting_mode_detail: editModeTpl.detail,
      is_recurring: editIsRec,
      recurring_frequency: editRecDisplayLabel,
      recurring_interval: editCleanInterval,
      recurring_unit: editCleanUnit,
      recurring_weekdays: editCleanWeekdays,
      agenda_notes: agenda_notes !== undefined ? String(agenda_notes) : (rec.agenda_notes || ''),
      attendance: nextAtt,
      guests: finalGuests,
      guest_attendance: nextGuestAtt
    };

    // Optionally propagate updated time, title, attendees & guests to the recurring rule AND all upcoming occurrences in this series
    let updatedSeriesCount = 0;
    let matchedRule = (govStore.recurringRules || []).find(r =>
      (rec.recurring_rule_id && r.id === rec.recurring_rule_id) ||
      (r.is_active && String(r.title || '').trim().toLowerCase() === String(existing.title || '').trim().toLowerCase())
    );
    if (editRecProvided && editIsRec && !matchedRule) {
      const newRuleId = 'mrule_' + Date.now();
      matchedRule = {
        id: newRuleId,
        parent_meeting_id: meetingId,
        title: finalTitle,
        workspace_id: finalWsId,
        creator_id: req.user.id,
        scope: govStore.records[meetingId].scope,
        meeting_mode: editModeTpl.mode,
        meeting_mode_detail: editModeTpl.detail,
        frequency: editRawFreq || 'weekly',
        interval_count: editCleanInterval,
        interval_unit: editCleanUnit,
        weekdays: editCleanWeekdays,
        frequency_label: editRecDisplayLabel,
        start_time: finalStart.substring(0, 5),
        end_time: finalEnd.substring(0, 5),
        user_ids: finalUserIds,
        guests: finalGuests,
        starts_from: finalDate,
        last_generated_date: finalDate,
        completed_occurrences: 1,
        is_active: true,
        created_at: new Date().toISOString()
      };
      govStore.recurringRules = Array.isArray(govStore.recurringRules) ? govStore.recurringRules : [];
      govStore.recurringRules.push(matchedRule);
      govStore.records[meetingId].recurring_rule_id = newRuleId;
    } else if (matchedRule && editRecProvided && editIsRec) {
      matchedRule.frequency = editRawFreq || matchedRule.frequency || 'weekly';
      matchedRule.interval_count = editCleanInterval;
      matchedRule.interval_unit = editCleanUnit;
      matchedRule.weekdays = editCleanWeekdays;
      matchedRule.frequency_label = editRecDisplayLabel;
      govStore.records[meetingId].recurring_rule_id = matchedRule.id;
    } else if (matchedRule && !rec.recurring_rule_id) {
      govStore.records[meetingId].recurring_rule_id = matchedRule.id;
      govStore.records[meetingId].is_recurring = true;
      govStore.records[meetingId].recurring_frequency = matchedRule.frequency_label || matchedRule.frequency;
    }

    // One occurrence moved to another date: keep the series from showing it again on the old date
    if (matchedRule && rec.recurring_rule_id === matchedRule.id && finalDate !== origDate) {
      matchedRule.excluded_dates = Array.isArray(matchedRule.excluded_dates) ? matchedRule.excluded_dates : [];
      if (!matchedRule.excluded_dates.includes(origDate)) matchedRule.excluded_dates.push(origDate);
    }

    if (update_recurring_series && matchedRule) {
      const oldRuleTitle = String(matchedRule.title || existing.title || '').trim().toLowerCase();
      matchedRule.title = finalTitle;
      matchedRule.workspace_id = finalWsId;
      matchedRule.scope = govStore.records[meetingId].scope;
      matchedRule.meeting_mode = editModeTpl.mode;
      matchedRule.meeting_mode_detail = editModeTpl.detail;
      matchedRule.start_time = finalStart.substring(0, 5);
      matchedRule.end_time = finalEnd.substring(0, 5);
      matchedRule.user_ids = finalUserIds;
      matchedRule.guests = finalGuests;

      // Update EVERY upcoming/today non-completed meeting row belonging to this same series
      const todayStr = getLocalDateStr();
      const [futureRows] = await pool.query(
        'SELECT id, title, start_date_time, end_date_time FROM meetings WHERE id != ? AND DATE(start_date_time) >= ?',
        [meetingId, todayStr]
      );
      const startTimeSql = finalStart.length === 5 ? `${finalStart}:00` : finalStart;
      const endTimeSql = finalEnd.length === 5 ? `${finalEnd}:00` : finalEnd;

      const allowedWeekdays = matchedRule.frequency === 'weekdays' ? normalizeWeekdays(matchedRule.weekdays) : [];
      for (const fRow of futureRows) {
        const fRec = govStore.records[fRow.id] || {};
        const belongsToSeries =
          (fRec.recurring_rule_id && fRec.recurring_rule_id === matchedRule.id) ||
          (String(fRow.title || '').trim().toLowerCase() === oldRuleTitle);
        if (!belongsToSeries || fRec.status === 'completed') continue;

        const fDate = String(fRow.start_date_time).substring(0, 10);
        // If series is now restricted to Specific Days (e.g. Friday only), remove any stale pre-seeded rows on other weekdays (e.g. old Wednesday slots)
        if (allowedWeekdays.length > 0 && fDate) {
          const fDow = new Date(fDate + 'T12:00:00Z').getUTCDay();
          if (!allowedWeekdays.includes(fDow)) {
            await pool.query('DELETE FROM meeting_user WHERE meeting_id = ?', [fRow.id]);
            await pool.query('DELETE FROM client_meeting WHERE meeting_id = ?', [fRow.id]);
            await pool.query('DELETE FROM meetings WHERE id = ?', [fRow.id]);
            if (fRec.google_event_id && fRec.google_event_id !== matchedRule.google_event_id) {
              deleteGoogleCalendarEvent(fRec.google_event_id).catch(() => {});
            }
            delete govStore.records[fRow.id];
            continue;
          }
        }
        const fNewStartDt = `${fDate} ${startTimeSql}`;
        const fNewEndDt = `${fDate} ${endTimeSql}`;
        await pool.query(
          'UPDATE meetings SET workspace_id = ?, title = ?, start_date_time = ?, end_date_time = ?, updated_at = NOW() WHERE id = ?',
          [finalWsId, finalTitle, fNewStartDt, fNewEndDt, fRow.id]
        );
        if (Array.isArray(user_ids)) {
          await pool.query('DELETE FROM meeting_user WHERE meeting_id = ?', [fRow.id]);
          if (finalUserIds.length > 0) {
            await pool.query('INSERT INTO meeting_user (meeting_id, user_id) VALUES ?', [finalUserIds.map(uid => [fRow.id, uid])]);
          }
        }
        const fExistingAtt = fRec.attendance || {};
        const fNextAtt = {};
        finalUserIds.forEach(uid => {
          fNextAtt[uid] = fExistingAtt[uid] || { status: 'pending', note: '', updated_at: null };
        });
        const fExistingGuestAtt = fRec.guest_attendance || {};
        const fNextGuestAtt = {};
        finalGuests.forEach(g => {
          fNextGuestAtt[g.id] = fExistingGuestAtt[g.id] || { status: 'pending', note: '', updated_at: null };
        });
        govStore.records[fRow.id] = {
          ...fRec,
          meeting_id: fRow.id,
          recurring_rule_id: matchedRule.id,
          is_recurring: true,
          recurring_frequency: matchedRule.frequency_label || matchedRule.frequency,
          recurring_weekdays: allowedWeekdays,
          scope: govStore.records[meetingId].scope,
          agenda_notes: govStore.records[meetingId].agenda_notes,
          attendance: fNextAtt,
          guests: finalGuests,
          guest_attendance: fNextGuestAtt
        };
        updatedSeriesCount++;
      }
    }

    // Google Calendar: changing one date of a series takes that date out of the series event and gives it its own event
    const editedRec = govStore.records[meetingId];
    const isSeriesSync = Boolean(update_recurring_series && matchedRule);
    const editOwnEventId = getOwnGoogleEventId(rec, matchedRule);
    const emailKey = list => (list || []).map(g => String(g.email || '').trim().toLowerCase()).filter(Boolean).sort().join();
    const seriesModeTpl = formatMeetingModeTemplate(matchedRule?.meeting_mode || 'on_location', matchedRule?.meeting_mode_detail || '');
    const isPlainSeriesDate = Boolean(!isSeriesSync && matchedRule?.google_event_id && !editOwnEventId && !isDetachedOccurrence(rec));
    const differsFromSeries = isPlainSeriesDate && (
      finalDate !== origDate ||
      finalTitle !== matchedRule.title ||
      finalStart.substring(0, 5) !== String(matchedRule.start_time).substring(0, 5) ||
      finalEnd.substring(0, 5) !== String(matchedRule.end_time).substring(0, 5) ||
      [...finalUserIds].sort().join() !== (matchedRule.user_ids || []).map(Number).sort().join() ||
      emailKey(finalGuests) !== emailKey(matchedRule.guests) ||
      editModeTpl.mode !== seriesModeTpl.mode || editModeTpl.detail !== seriesModeTpl.detail
    );
    if (differsFromSeries) {
      editedRec.google_event_id = null;
      editedRec.google_detached_from = origDate;
    } else if (isSeriesSync) {
      editedRec.google_detached_from = null;
    }

    await saveMeetingGovernanceStore(govStore);

    // Sync edited meeting (or entire recurring series with RRULE) to Google Calendar
    const [editAttRows] = finalUserIds.length
      ? await pool.query('SELECT email FROM users WHERE id IN (?) AND email IS NOT NULL', [finalUserIds])
      : [[]];
    const editAttEmails = [...editAttRows.map(r => r.email), ...finalGuests.map(g => g.email).filter(Boolean)];
    const editRecurrence = isSeriesSync
      ? buildGoogleSeriesRecurrence(matchedRule, govStore.records, editCalCfg, finalDate)
      : null;
    const targetGcalEventId = isSeriesSync
      ? (matchedRule.google_event_id || rec.google_event_id || null)
      : editOwnEventId;
    const detachedToResync = []; // postponed or individually edited dates keep their own event

    // If updating a recurring series, clean up any old per-occurrence Google Calendar events so old times never linger
    if (isSeriesSync) {
      const keepId = matchedRule.google_event_id || null;
      const oldSeriesTitle = String(existing.title || '').trim().toLowerCase();
      for (const [mKey, rObj] of Object.entries(govStore.records || {})) {
        if (!rObj || !rObj.google_event_id) continue;
        if (keepId && rObj.google_event_id === keepId) continue;
        const belongs = (rObj.recurring_rule_id && rObj.recurring_rule_id === matchedRule.id) || Number(mKey) === meetingId;
        if (belongs && Number(mKey) !== meetingId && isDetachedOccurrence(rObj)) {
          detachedToResync.push({ id: Number(mKey), eventId: rObj.google_event_id });
          continue;
        }
        if (belongs && rObj.google_event_id !== targetGcalEventId) {
          deleteGoogleCalendarEvent(rObj.google_event_id).catch(() => {});
          rObj.google_event_id = null;
          rObj.google_html_link = null;
        }
      }
      await saveMeetingGovernanceStore(govStore);
    }

    const skipGoogle = editedRec.status === 'cancelled' || (isPlainSeriesDate && !differsFromSeries);
    if (!skipGoogle) (differsFromSeries ? removeGoogleSeriesDate(matchedRule.google_event_id, origDate) : Promise.resolve()).then(() => syncMeetingToGoogleCalendar({
      meetingId,
      title: finalTitle,
      date: finalDate,
      startTime: finalStart,
      endTime: finalEnd,
      description: [editModeTpl.plainTextLine, govStore.records[meetingId]?.agenda_notes || ''].filter(Boolean).join('\n'),
      location: editModeTpl.locationStr,
      attendeeEmails: editAttEmails,
      existingEventId: targetGcalEventId,
      recurrence: editRecurrence
    })).then(async (gRes) => {
      if (gRes && gRes.eventId) {
        const latestGov = await getMeetingGovernanceStore();
        let changed = false;
        if (latestGov.records[meetingId]) {
          latestGov.records[meetingId].google_event_id = gRes.eventId;
          latestGov.records[meetingId].google_html_link = gRes.htmlLink;
          changed = true;
        }
        if (isSeriesSync) {
          const rObj = (latestGov.recurringRules || []).find(r => r.id === matchedRule.id);
          if (rObj) {
            rObj.google_event_id = gRes.eventId;
            rObj.google_html_link = gRes.htmlLink;
            changed = true;
          }
        }
        if (changed) await saveMeetingGovernanceStore(latestGov);
      }
      for (const d of detachedToResync) {
        const [[row]] = await pool.query('SELECT * FROM meetings WHERE id = ? AND DATE(start_date_time) >= ?', [d.id, getLocalDateStr()]);
        if (!row) continue;
        await syncMeetingToGoogleCalendar({
          meetingId: d.id,
          title: row.title,
          date: String(row.start_date_time).substring(0, 10),
          startTime: String(row.start_date_time).substring(11, 16),
          endTime: String(row.end_date_time).substring(11, 16),
          location: editModeTpl.locationStr,
          attendeeEmails: editAttEmails,
          existingEventId: d.eventId
        });
      }
    }).catch(() => {});

    // Notification dispatch strictly honors `notify_mode` ('none' | 'new_only' | 'all')
    const actorName = `${req.user.first_name} ${req.user.last_name}`.trim();
    const targetNotifyUsers = notify_mode === 'all'
      ? finalUserIds
      : (notify_mode === 'new_only' ? newlyAddedUserIds : []);
    const targetNotifyGuests = notify_mode === 'all'
      ? finalGuests
      : (notify_mode === 'new_only' ? newlyAddedGuests : []);

    if (targetNotifyUsers.length > 0) {
      await notifyUsersAndSendEmail({
        workspace_id: finalWsId,
        from_user_id: req.user.id,
        type: 'meeting',
        type_id: meetingId,
        action: 'assigned',
        title: `${editModeTpl.icon} Meeting Updated (${editModeTpl.shortLabel}): ${finalTitle}`,
        message: `${actorName} ${notify_mode === 'new_only' ? 'added you to' : 'updated'} meeting "${finalTitle}" on ${finalDate} (${formatTime12h(finalStart)} – ${formatTime12h(finalEnd)}). ${editModeTpl.plainTextLine}.`,
        emailSubject: `${editModeTpl.icon} [${editModeTpl.shortLabel} • Meeting ${notify_mode === 'new_only' ? 'Invitation' : 'Updated'}] ${finalTitle} — ${finalDate} (${formatTime12h(finalStart)})`,
        emailHtml: `
          <p><strong>${actorName}</strong> ${notify_mode === 'new_only' ? 'added you to a scheduled' : 'updated the details for a scheduled'} <strong>${editModeTpl.label}</strong>:</p>
          <div style="background: ${editModeTpl.emailBoxBg}; padding: 16px; border-left: 4px solid ${editModeTpl.emailBorderColor}; margin: 14px 0; border-radius: 6px;">
            <p style="margin: 0 0 6px 0;"><strong>Meeting:</strong> ${finalTitle}</p>
            ${editModeTpl.emailModeHtml}
            <p style="margin: 0 0 6px 0;"><strong>Date &amp; Time:</strong> ${finalDate} (${formatTime12h(finalStart)} – ${formatTime12h(finalEnd)})</p>
            ${agenda_notes ? `<p style="margin: 6px 0 0 0;"><strong>Agenda:</strong> ${agenda_notes}</p>` : ''}
          </div>
        `,
        user_ids: targetNotifyUsers,
        send_email: true
      });
    }

    if (targetNotifyGuests.length > 0) {
      await sendEmailToGuests(targetNotifyGuests, {
        subject: `📅 [Meeting Invitation] ${finalTitle} — ${finalDate} (${formatTime12h(finalStart)})`,
        html: `
          <p><strong>${actorName}</strong> has invited you to a meeting:</p>
          <div style="background: #f0fdf4; padding: 16px; border-left: 4px solid #059669; margin: 14px 0;">
            <p style="margin: 0 0 6px 0;"><strong>Meeting:</strong> ${finalTitle}</p>
            <p style="margin: 0;"><strong>Date &amp; Time:</strong> ${finalDate} (${formatTime12h(finalStart)} – ${formatTime12h(finalEnd)})</p>
          </div>
        `
      });
    }

    const notifyLabel = notify_mode === 'none'
      ? 'Saved silently (no notifications sent)'
      : (notify_mode === 'new_only'
        ? `Saved & notified ${targetNotifyUsers.length} newly added member(s)`
        : `Saved & notified all ${targetNotifyUsers.length} attendee(s)`);

    const seriesNote = (update_recurring_series && matchedRule)
      ? ` • Updated recurring series "${finalTitle}"${updatedSeriesCount > 0 ? ` (+${updatedSeriesCount} upcoming occurrence${updatedSeriesCount === 1 ? '' : 's'})` : ' (all future slots aligned)'}`
      : '';
    res.json({ error: false, message: notifyLabel + seriesNote, id: meetingId, updatedSeriesCount });
  } catch (err) {
    console.error('[DB Transaction Error]:', err);
    await conn.rollback();
    res.status(500).json({ error: true, message: err.message });
  } finally {
    conn.release();
  }
});

// Manually Notify Selected Attendees (Email + In-App + WhatsApp) for a Recent or Current Meeting
app.post('/api/meetings/:id/notify', authMiddleware, async (req, res) => {
  try {
    const meetingId = Number(req.params.id);
    const [mRows] = await pool.query('SELECT * FROM meetings WHERE id = ? LIMIT 1', [meetingId]);
    if (!mRows.length) {
      return res.status(404).json({ error: true, message: 'Meeting not found' });
    }
    const mt = mRows[0];
    const { user_ids = [], custom_note = '' } = req.body;
    const targetIds = [...new Set((Array.isArray(user_ids) ? user_ids : []).map(Number).filter(Boolean))];
    if (targetIds.length === 0) {
      return res.status(400).json({ error: true, message: 'Please select at least one participant to notify.' });
    }

    const mDate = String(mt.start_date_time).substring(0, 10);
    const mStart = String(mt.start_date_time).substring(11, 16);
    const mEnd = String(mt.end_date_time).substring(11, 16);
    const actorName = `${req.user.first_name} ${req.user.last_name}`.trim();
    const noteClean = String(custom_note || '').trim();

    const result = await notifyUsersAndSendEmail({
      workspace_id: mt.workspace_id,
      from_user_id: req.user.id,
      type: 'meeting',
      type_id: meetingId,
      action: 'starting_soon',
      title: `Meeting Reminder: ${mt.title}`,
      message: `${actorName} sent a meeting reminder for "${mt.title}" on ${mDate} (${formatTime12h(mStart)} – ${formatTime12h(mEnd)}).${noteClean ? ` Note: ${noteClean}` : ''}`,
      emailSubject: `🔔 [Meeting Reminder] ${mt.title} — ${mDate} (${formatTime12h(mStart)})`,
      emailHtml: `
        <p><strong>${actorName}</strong> sent you a reminder for the following meeting:</p>
        <div style="background: #eff6ff; padding: 16px; border-left: 4px solid #2563eb; margin: 14px 0;">
          <p style="margin: 0 0 6px 0;"><strong>Meeting:</strong> ${mt.title}</p>
          <p style="margin: 0 0 6px 0;"><strong>Date &amp; Time:</strong> ${mDate} (${formatTime12h(mStart)} – ${formatTime12h(mEnd)})</p>
          ${noteClean ? `<p style="margin: 6px 0 0 0; color: #1d4ed8;"><strong>Message:</strong> ${noteClean}</p>` : ''}
        </div>
      `,
      user_ids: targetIds,
      send_email: true
    });

    res.json({
      error: false,
      message: `Notified ${result.notified} attendee(s) (Emails: ${result.emailed}${result.whatsapp ? `, WhatsApp: ${result.whatsapp}` : ''})`,
      result
    });
  } catch (err) {
    res.status(500).json({ error: true, message: err.message });
  }
});

// Save Meeting Attendance & Minutes of Meeting (MoM) + Optional Email Summary to Team/Management
app.put('/api/meetings/:id/governance', authMiddleware, async (req, res) => {
  try {
    const meetingId = Number(req.params.id);
    const [mRows] = await pool.query('SELECT * FROM meetings WHERE id = ? LIMIT 1', [meetingId]);
    if (!mRows.length) {
      return res.status(404).json({ error: true, message: 'Meeting not found' });
    }
    const mt = mRows[0];

    const {
      status, // 'scheduled' | 'completed' | 'postponed'
      attendance, // { [userId]: { status: 'present' | 'late' | 'absent' | 'excused', note: '' } }
      guests, // optional updated array of { id, name, email, company, type }
      guest_attendance, // { [guestId]: { status: 'present' | 'late' | 'absent' | 'excused', note: '' } }
      mom_discussion,
      mom_highlights,
      mom_decisions,
      create_tasks = [], // optional array of follow-up action tasks [{ title, project_id, assignee_id, due_date }]
      email_mom_to_participants = false
    } = req.body;

    const govStore = await getMeetingGovernanceStore();
    const existing = govStore.records[meetingId] || {
      meeting_id: meetingId,
      scope: 'team',
      is_recurring: false,
      recurring_frequency: null,
      status: 'scheduled',
      attendance: {},
      guests: [],
      guest_attendance: {},
      mom_discussion: '',
      mom_highlights: '',
      mom_decisions: ''
    };

    const actorName = `${req.user.first_name} ${req.user.last_name}`.trim();
    const nowStr = new Date().toISOString().replace('T', ' ').substring(0, 16);

    const updatedRecord = {
      ...existing,
      status: status || existing.status || 'completed',
      attendance: attendance !== undefined ? attendance : existing.attendance,
      guests: Array.isArray(guests) ? guests : (existing.guests || []),
      guest_attendance: guest_attendance !== undefined ? guest_attendance : (existing.guest_attendance || {}),
      mom_discussion: mom_discussion !== undefined ? String(mom_discussion).trim() : existing.mom_discussion,
      mom_highlights: mom_highlights !== undefined ? String(mom_highlights).trim() : existing.mom_highlights,
      mom_decisions: mom_decisions !== undefined ? String(mom_decisions).trim() : existing.mom_decisions,
      mom_recorded_by: actorName,
      mom_updated_at: nowStr
    };

    govStore.records[meetingId] = updatedRecord;
    await saveMeetingGovernanceStore(govStore);

    // Optional: Create instant follow-up tasks from MoM Action Items
    let createdTasksCount = 0;
    if (Array.isArray(create_tasks) && create_tasks.length > 0) {
      for (const ct of create_tasks) {
        if (!ct.title || !ct.project_id) continue;
        const [insT] = await pool.query(`
          INSERT INTO tasks
            (workspace_id, project_id, title, description, billing_type, status_id, priority_id, start_date, due_date, created_by, completion_percentage, created_at, updated_at)
          VALUES (?, ?, ?, ?, 'none', 28, 3, CURDATE(), ?, ?, 0, NOW(), NOW())
        `, [
          mt.workspace_id || 5,
          Number(ct.project_id),
          ct.title.trim(),
          `<p>Action item from Meeting MoM: <strong>${mt.title}</strong> (${String(mt.start_date_time).substring(0, 10)})</p>`,
          ct.due_date || new Date().toISOString().substring(0, 10),
          req.user.id
        ]);
        const newTid = insT.insertId;
        if (ct.assignee_id) {
          await pool.query('INSERT INTO task_user (task_id, user_id) VALUES (?, ?)', [newTid, Number(ct.assignee_id)]);
        }
        createdTasksCount++;
      }
    }

    // Optional: Email the recorded Attendance & Minutes of Meeting (MoM) to participants
    if (email_mom_to_participants) {
      const [mUsers] = await pool.query(`
        SELECT u.id, u.first_name, u.last_name
        FROM meeting_user mu
        JOIN users u ON u.id = mu.user_id
        WHERE mu.meeting_id = ?
      `, [meetingId]);
      const pIds = mUsers.map(u => u.id);

      const attLines = mUsers.map(u => {
        const st = (updatedRecord.attendance?.[u.id]?.status || 'pending').toUpperCase();
        return `<li><strong>${u.first_name} ${u.last_name || ''} (Team):</strong> ${st}</li>`;
      }).join('');

      const guestAttLines = (updatedRecord.guests || []).map(g => {
        const gst = (updatedRecord.guest_attendance?.[g.id]?.status || 'pending').toUpperCase();
        return `<li><strong>${g.name} (Guest):</strong> ${gst}</li>`;
      }).join('');

      const emailBodyHtml = `
        <p><strong>${actorName}</strong> has published the official <strong>Attendance & Minutes of Meeting (MoM)</strong> for <strong>${mt.title}</strong>:</p>
        <div style="background: #f8fafc; padding: 16px; border-left: 4px solid #2563eb; margin: 14px 0;">
          <p style="margin: 0 0 8px 0;"><strong>Date & Time:</strong> ${mt.start_date_time} – ${String(mt.end_date_time).substring(11, 16)}</p>
          <p style="margin: 0 0 6px 0;"><strong>Attendance Roll-Call (Team & Guests):</strong></p>
          <ul style="margin: 0 0 12px 0; padding-left: 20px;">${attLines}${guestAttLines}</ul>
          ${updatedRecord.mom_highlights ? `<p style="margin: 0 0 4px 0; color: #b45309;"><strong>⭐ Key Team Highlights & Escalations:</strong></p><p style="margin: 0 0 12px 0; white-space: pre-line;">${updatedRecord.mom_highlights}</p>` : ''}
          ${updatedRecord.mom_discussion ? `<p style="margin: 0 0 4px 0;"><strong>💬 Discussion Summary (Minutes of Meeting):</strong></p><p style="margin: 0 0 12px 0; white-space: pre-line;">${updatedRecord.mom_discussion}</p>` : ''}
          ${updatedRecord.mom_decisions ? `<p style="margin: 0 0 4px 0; color: #047857;"><strong>✅ Action Decisions & Next Steps:</strong></p><p style="margin: 0; white-space: pre-line;">${updatedRecord.mom_decisions}</p>` : ''}
        </div>
      `;

      if (pIds.length > 0) {
        await notifyUsersAndSendEmail({
          workspace_id: mt.workspace_id,
          from_user_id: req.user.id,
          type: 'meeting',
          type_id: meetingId,
          action: 'mom_published',
          title: `Minutes of Meeting (MoM) Recorded: ${mt.title}`,
          message: `${actorName} recorded Attendance & Minutes of Meeting for "${mt.title}".`,
          emailSubject: `📝 Minutes of Meeting (MoM) & Attendance: ${mt.title} (${String(mt.start_date_time).substring(0, 10)})`,
          emailHtml: emailBodyHtml,
          user_ids: pIds,
          send_email: true
        });
      }

      if ((updatedRecord.guests || []).length > 0) {
        await sendEmailToGuests(updatedRecord.guests, {
          subject: `📝 Minutes of Meeting (MoM) & Attendance: ${mt.title} (${String(mt.start_date_time).substring(0, 10)})`,
          html: emailBodyHtml
        });
      }
    }

    res.json({
      error: false,
      message: `Attendance & Minutes of Meeting saved${createdTasksCount ? ` (+${createdTasksCount} follow-up task created)` : ''}${email_mom_to_participants ? ' & emailed to team' : ''}`,
      record: updatedRecord
    });
  } catch (err) {
    res.status(500).json({ error: true, message: err.message });
  }
});

// Toggle or Delete Recurring Meeting Rule (Admin / Super Admin Only)
// Turns one auto-projected (green) calendar card into a saved meeting so it can be edited, postponed, cancelled or deleted
let occurrenceQueue = Promise.resolve();
app.post('/api/meetings/recurring/:ruleId/occurrence', authMiddleware, async (req, res) => {
  const run = occurrenceQueue.then(async () => {
    const date = String(req.body?.date || '');
    const govStore = await getMeetingGovernanceStore();
    const rule = govStore.recurringRules.find(r => r.id === req.params.ruleId && r.is_active);
    if (!rule) return [404, { error: true, message: 'This repeating meeting no longer exists. Please refresh.' }];

    const uid = Number(req.user.id);
    const allowed = req.user.isAdminOrHasAllDataAccess || Number(rule.creator_id) === uid || (rule.user_ids || []).map(Number).includes(uid);
    if (!allowed) return [403, { error: true, message: 'You are not part of this meeting.' }];

    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || isNaN(new Date(date + 'T12:00:00Z'))) {
      return [400, { error: true, message: 'A valid date is required.' }];
    }
    const existingId = await findSeriesOccurrenceId(rule, date, govStore);
    if (existingId) return [200, { error: false, id: existingId }];

    const isSeriesDate = projectRecurringMeetingsForRange({
      rules: [rule],
      rangeStart: addDaysToDateStr(date, -10),
      rangeEnd: date,
      calCfg: await getHolidayCalendarConfig()
    }).some(m => m.start_date_time.startsWith(date));
    if (!isSeriesDate) return [400, { error: true, message: 'This meeting does not repeat on that date. Please refresh.' }];

    const id = await createSeriesOccurrence(rule, date, govStore);
    await saveMeetingGovernanceStore(govStore);
    return [200, { error: false, id }];
  });
  occurrenceQueue = run.catch(() => {});
  try {
    const [status, body] = await run;
    res.status(status).json(body);
  } catch (err) {
    res.status(500).json({ error: true, message: err.message });
  }
});

app.delete('/api/meetings/recurring/:ruleId', authMiddleware, async (req, res) => {
  if (!req.user.isStrictAdmin) {
    return res.status(403).json({ error: true, message: 'Only Super Admin or Admin can stop a recurring meeting rule.' });
  }
  try {
    const { ruleId } = req.params;
    const govStore = await getMeetingGovernanceStore();
    const targetRule = (govStore.recurringRules || []).find(r => r.id === ruleId);
    if (targetRule && targetRule.google_event_id) {
      deleteGoogleCalendarEvent(targetRule.google_event_id).catch(() => {});
    }
    govStore.recurringRules = (govStore.recurringRules || []).filter(r => r.id !== ruleId);
    await saveMeetingGovernanceStore(govStore);
    res.json({ error: false, message: 'Recurring meeting schedule stopped (and removed from Google Calendar if synced)' });
  } catch (err) {
    res.status(500).json({ error: true, message: err.message });
  }
});

// Monthly Executive Meetings, Attendance & MoM Report for Higher Management
app.get('/api/meetings/monthly-report', authMiddleware, async (req, res) => {
  try {
    const month = req.query.month || new Date().toISOString().substring(0, 7); // YYYY-MM
    const workspace_id = req.query.workspace_id;
    const heldWsIds = await getHeldWorkspaceIds();

    let where = 'WHERE DATE_FORMAT(m.start_date_time, "%Y-%m") = ?';
    const params = [month];
    if (heldWsIds.length) {
      where += ` AND m.workspace_id NOT IN (${heldWsIds.join(',')})`;
    }
    if (workspace_id && workspace_id !== 'all') {
      where += ' AND m.workspace_id = ?';
      params.push(Number(workspace_id));
    }
    if (!req.user.isAdminOrHasAllDataAccess) {
      where += ' AND (m.id IN (SELECT meeting_id FROM meeting_user WHERE user_id = ?) OR m.user_id = ?)';
      params.push(req.user.id, String(req.user.id));
    }

    const [meetings] = await pool.query(`
      SELECT m.*, w.title AS workspace_title
      FROM meetings m
      LEFT JOIN workspaces w ON w.id = m.workspace_id
      ${where}
      ORDER BY m.start_date_time ASC
    `, params);

    const govStore = await getMeetingGovernanceStore();
    const [allUsers] = await pool.query('SELECT id, first_name, last_name, email FROM users WHERE status = 1');
    const userStatsMap = {};
    allUsers.forEach(u => {
      userStatsMap[u.id] = {
        user_id: u.id,
        name: `${u.first_name} ${u.last_name || ''}`.trim(),
        email: u.email,
        invited: 0,
        present: 0,
        late: 0,
        excused: 0,
        absent: 0,
        pending: 0,
        attendance_rate: 0
      };
    });

    let mUsers = [];
    if (meetings.length > 0) {
      const mIds = meetings.map(m => m.id);
      const [muRows] = await pool.query(`
        SELECT mu.meeting_id, u.id, u.first_name, u.last_name, u.email
        FROM meeting_user mu
        JOIN users u ON u.id = mu.user_id
        WHERE mu.meeting_id IN (?)
      `, [mIds]);
      mUsers = muRows;
    }

    const uByMeeting = {};
    mUsers.forEach(row => {
      (uByMeeting[row.meeting_id] = uByMeeting[row.meeting_id] || []).push(row);
    });

    let totalSessions = meetings.length;
    let completedWithMom = 0;
    let teamMeetingsCount = 0;
    let individualMeetingsCount = 0;
    let totalAttendanceSeats = 0;
    let totalAttendedSeats = 0;
    let totalGuestsInvited = 0;
    let totalGuestsAttended = 0;

    const guestStatsMap = {};
    const momDigest = [];

    meetings.forEach(m => {
      const participants = uByMeeting[m.id] || [];
      const rec = govStore.records[m.id] || {};
      const scope = rec.scope || (participants.length <= 2 ? 'individual' : 'team');
      if (scope === 'individual') individualMeetingsCount++;
      else teamMeetingsCount++;

      const hasMom = Boolean((rec.mom_discussion && rec.mom_discussion.trim()) || (rec.mom_highlights && rec.mom_highlights.trim()) || (rec.mom_decisions && rec.mom_decisions.trim()));
      if (hasMom || rec.status === 'completed') completedWithMom++;

      const attDetails = [];
      participants.forEach(p => {
        const st = rec.attendance?.[p.id]?.status || 'pending';
        if (userStatsMap[p.id]) {
          userStatsMap[p.id].invited++;
          if (st === 'present') userStatsMap[p.id].present++;
          else if (st === 'late') userStatsMap[p.id].late++;
          else if (st === 'excused') userStatsMap[p.id].excused++;
          else if (st === 'absent') userStatsMap[p.id].absent++;
          else userStatsMap[p.id].pending++;
        }
        if (st !== 'pending') {
          totalAttendanceSeats++;
          if (st === 'present' || st === 'late') totalAttendedSeats++;
        }
        attDetails.push({
          user_id: p.id,
          name: `${p.first_name} ${p.last_name || ''}`.trim(),
          status: st,
          role_type: 'team'
        });
      });

      const guestList = Array.isArray(rec.guests) ? rec.guests : [];
      guestList.forEach(g => {
        const gst = rec.guest_attendance?.[g.id]?.status || 'pending';
        const gKey = (g.email && g.email.trim()) ? g.email.trim().toLowerCase() : `name:${String(g.name || 'Guest').trim().toLowerCase()}`;
        if (!guestStatsMap[gKey]) {
          guestStatsMap[gKey] = {
            name: g.name || 'Guest',
            email: g.email || '',
            organization: g.organization || g.company || '',
            invited: 0,
            present: 0,
            late: 0,
            excused: 0,
            absent: 0,
            pending: 0,
            attendance_rate: 0,
            appearances: []
          };
        }
        const gs = guestStatsMap[gKey];
        gs.invited++;
        totalGuestsInvited++;
        if (gst === 'present') { gs.present++; totalGuestsAttended++; }
        else if (gst === 'late') { gs.late++; totalGuestsAttended++; }
        else if (gst === 'excused') gs.excused++;
        else if (gst === 'absent') gs.absent++;
        else gs.pending++;

        gs.appearances.push({
          meeting_id: m.id,
          title: m.title,
          date: String(m.start_date_time).substring(0, 10),
          status: gst
        });

        attDetails.push({
          guest_id: g.id,
          name: `${g.name} (Guest)`,
          email: g.email || '',
          status: gst,
          role_type: 'guest'
        });
      });

      momDigest.push({
        id: m.id,
        title: m.title,
        workspace_title: m.workspace_title || 'General',
        date: String(m.start_date_time).substring(0, 10),
        start_time: String(m.start_date_time).substring(11, 16),
        end_time: String(m.end_date_time).substring(11, 16),
        scope,
        is_recurring: Boolean(rec.is_recurring),
        recurring_frequency: rec.recurring_frequency || null,
        status: rec.status || (hasMom ? 'completed' : 'scheduled'),
        postponed_count: Number(rec.postponed_count || 0),
        postponed_history: Array.isArray(rec.postponed_history) ? rec.postponed_history : [],
        mom_discussion: rec.mom_discussion || '',
        mom_highlights: rec.mom_highlights || '',
        mom_decisions: rec.mom_decisions || '',
        mom_recorded_by: rec.mom_recorded_by || null,
        mom_updated_at: rec.mom_updated_at || null,
        participants: attDetails
      });
    });

    const memberAttendanceScorecard = Object.values(userStatsMap)
      .filter(u => u.invited > 0)
      .map(u => {
        const evaluated = u.present + u.late + u.absent + u.excused;
        u.attendance_rate = evaluated > 0 ? Math.round(((u.present + u.late) / evaluated) * 100) : 0;
        return u;
      })
      .sort((a, b) => b.invited - a.invited);

    const guestAttendanceScorecard = Object.values(guestStatsMap)
      .map(g => {
        const evaluated = g.present + g.late + g.absent + g.excused;
        g.attendance_rate = evaluated > 0 ? Math.round(((g.present + g.late) / evaluated) * 100) : 0;
        return g;
      })
      .sort((a, b) => (b.present + b.late) - (a.present + a.late) || b.invited - a.invited);

    const overallAttendanceRate = totalAttendanceSeats > 0
      ? Math.round((totalAttendedSeats / totalAttendanceSeats) * 100)
      : 0;

    res.json({
      error: false,
      month,
      kpis: {
        totalSessions,
        completedWithMom,
        teamMeetingsCount,
        individualMeetingsCount,
        overallAttendanceRate,
        totalGuestsInvited,
        totalGuestsAttended,
        activeRecurringRules: (govStore.recurringRules || []).filter(r => r.is_active).length
      },
      memberAttendanceScorecard,
      guestAttendanceScorecard,
      momDigest
    });
  } catch (err) {
    res.status(500).json({ error: true, message: err.message });
  }
});

app.delete('/api/meetings/:id', authMiddleware, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const deleteSeries = String(req.query.scope || req.body?.scope || '').toLowerCase() === 'series';
    const [mtRows] = await pool.query('SELECT title, start_date_time FROM meetings WHERE id = ? LIMIT 1', [id]);
    const deletedMt = mtRows[0] || null;
    await pool.query('DELETE FROM meeting_user WHERE meeting_id = ?', [id]);
    await pool.query('DELETE FROM client_meeting WHERE meeting_id = ?', [id]);
    await pool.query('DELETE FROM meetings WHERE id = ?', [id]);
    const govStore = await getMeetingGovernanceStore();
    let govChanged = false;
    const rec = govStore.records[id];
    let deletedCount = 1;

    const matchedRule = deletedMt ? (govStore.recurringRules || []).find(r =>
      (rec && rec.recurring_rule_id && r.id === rec.recurring_rule_id) ||
      (r.is_active && String(r.title || '').trim().toLowerCase() === String(deletedMt.title || '').trim().toLowerCase())
    ) : null;

    if (deleteSeries && matchedRule) {
      // Stop the recurring rule & remove its master Google Calendar event
      matchedRule.is_active = false;
      if (matchedRule.google_event_id) {
        deleteGoogleCalendarEvent(matchedRule.google_event_id).catch(() => {});
        matchedRule.google_event_id = null;
        matchedRule.google_html_link = null;
      }
      // Also delete all upcoming non-completed occurrences belonging to this series
      const todayStr = getLocalDateStr();
      const seriesTitleLower = String(matchedRule.title || deletedMt?.title || '').trim().toLowerCase();
      const [futureRows] = await pool.query(
        'SELECT id, title FROM meetings WHERE DATE(start_date_time) >= ?',
        [todayStr]
      );
      for (const fRow of futureRows) {
        const fRec = govStore.records[fRow.id] || {};
        const belongs = (fRec.recurring_rule_id && fRec.recurring_rule_id === matchedRule.id) ||
          (seriesTitleLower && String(fRow.title || '').trim().toLowerCase() === seriesTitleLower);
        if (!belongs || fRec.status === 'completed') continue;
        await pool.query('DELETE FROM meeting_user WHERE meeting_id = ?', [fRow.id]);
        await pool.query('DELETE FROM client_meeting WHERE meeting_id = ?', [fRow.id]);
        await pool.query('DELETE FROM meetings WHERE id = ?', [fRow.id]);
        if (fRec.google_event_id) deleteGoogleCalendarEvent(fRec.google_event_id).catch(() => {});
        delete govStore.records[fRow.id];
        deletedCount++;
      }
      govChanged = true;
    } else if (deletedMt && matchedRule) {
      const delDate = String(deletedMt.start_date_time || '').substring(0, 10);
      if (delDate) {
        matchedRule.excluded_dates = Array.isArray(matchedRule.excluded_dates) ? matchedRule.excluded_dates : [];
        if (!matchedRule.excluded_dates.includes(delDate)) {
          matchedRule.excluded_dates.push(delDate);
          govChanged = true;
        }
      }
    }

    const googleRemoval = {
      ownEventId: getOwnGoogleEventId(rec, matchedRule),
      seriesEventId: matchedRule?.google_event_id || null, // already cleared when the whole series is deleted
      dateStr: String(deletedMt?.start_date_time || '').substring(0, 10),
      detached: isDetachedOccurrence(rec) || rec?.status === 'cancelled'
    };
    if (rec) {
      delete govStore.records[id];
      govChanged = true;
    }
    if (govChanged) await saveMeetingGovernanceStore(govStore);
    const googleResult = await removeMeetingFromGoogle(googleRemoval);
    res.json({
      error: false,
      message: (deleteSeries && matchedRule
        ? `Recurring series stopped & ${deletedCount} upcoming meeting(s) deleted`
        : 'Meeting deleted') + (googleResult === 'failed' ? '. It could not be removed from Google Calendar — see the log in Auto-Cron & Emails' : '')
    });
  } catch (err) {
    res.status(500).json({ error: true, message: err.message });
  }
});

// ==========================================
// 7. CRON & INSTANT NOTIFICATION ENDPOINTS
// ==========================================
app.get('/api/cron/status', authMiddleware, async (req, res) => {
  const todayStr = getLocalDateStr();
  const calCfg = await getHolidayCalendarConfig();
  const todayOffInfo = getOffDayInfo(todayStr, calCfg);
  const taskCal = calCfg.pause_recurring_tasks ? calCfg : null;

  const [recListRaw] = await pool.query(`
    SELECT rt.*, t.title AS task_title, t.due_date, p.title AS project_title,
           (SELECT GROUP_CONCAT(CONCAT(u.first_name, ' ', u.last_name) SEPARATOR ', ')
            FROM task_user tu JOIN users u ON u.id = tu.user_id WHERE tu.task_id = t.id) AS assignees,
           (SELECT tte.start_time FROM task_time_entries tte WHERE tte.task_id = t.id ORDER BY tte.id DESC LIMIT 1) AS start_time,
           (SELECT tte.end_time FROM task_time_entries tte WHERE tte.task_id = t.id ORDER BY tte.id DESC LIMIT 1) AS end_time
    FROM recurring_tasks rt
    JOIN tasks t ON t.id = rt.task_id
    LEFT JOIN projects p ON p.id = t.project_id
    ORDER BY rt.is_active DESC, rt.id DESC
  `);

  const recList = recListRaw.map(rt => {
    const lastDate = rt.last_created_at ? String(rt.last_created_at).substring(0, 10) : null;
    const startsFrom = rt.starts_from ? String(rt.starts_from).substring(0, 10) : todayStr;
    let nextRunDate = null;
    if (Number(rt.is_active) === 1) {
      if (!lastDate && startsFrom >= todayStr) {
        nextRunDate = taskCal ? advanceToWorkingDay(startsFrom, taskCal) : startsFrom;
      } else if (!lastDate && startsFrom < todayStr) {
        nextRunDate = taskCal ? advanceToWorkingDay(todayStr, taskCal) : todayStr;
      } else {
        nextRunDate = computeNextRecurringSlotDate({
          frequency: rt.frequency,
          last_generated_date: lastDate,
          starts_from: startsFrom
        }, taskCal);
      }
    }
    return {
      ...rt,
      next_run_date: nextRunDate,
      time_slot: (rt.start_time && rt.end_time) ? `${formatTime12h(rt.start_time)} – ${formatTime12h(rt.end_time)}` : null
    };
  });

  const [remList] = await pool.query(`
    SELECT r.*, t.title AS task_title, p.title AS project_title,
           (SELECT GROUP_CONCAT(CONCAT(u.first_name, ' ', u.last_name) SEPARATOR ', ')
            FROM task_user tu JOIN users u ON u.id = tu.user_id WHERE tu.task_id = t.id) AS assignees,
           (SELECT COUNT(*) FROM recurring_tasks rt WHERE rt.task_id = t.id AND rt.is_active = 1) AS has_recurring
    FROM reminders r
    JOIN tasks t ON t.id = r.remindable_id
    LEFT JOIN projects p ON p.id = t.project_id
    WHERE r.remindable_type LIKE '%Task'
    ORDER BY r.id DESC
  `);

  res.json({
    error: false,
    cronState,
    serverToday: todayStr,
    holidayCalendar: calCfg,
    todayOffInfo,
    recurringTasks: recList,
    reminders: remList
  });
});

// Company Holiday & Weekly Off-Day Calendar Settings Endpoints
app.get('/api/settings/holiday-calendar', authMiddleware, async (req, res) => {
  try {
    const config = await getHolidayCalendarConfig();
    res.json({ error: false, config, todayOffInfo: getOffDayInfo(getLocalDateStr(), config) });
  } catch (err) {
    res.status(500).json({ error: true, message: err.message });
  }
});

app.put('/api/settings/holiday-calendar', authMiddleware, async (req, res) => {
  const canManage = req.user.isStrictAdmin || req.user.permissions.includes('manage_system_notifications');
  if (!canManage) {
    return res.status(403).json({ error: true, message: 'Only Super Admin / Admin can update Company Calendar & Holidays.' });
  }
  try {
    const saved = await saveHolidayCalendarConfig(req.body || {});
    addCronLog('HOLIDAY', `Updated Company Calendar: ${saved.weekly_off_days.map(d => WEEKDAY_NAMES[d]).join(', ') || 'No weekly off'} & ${saved.holidays.length} public holiday(s)`);
    res.json({ error: false, message: 'Company Holiday & Off-Day Calendar saved!', config: saved });
  } catch (err) {
    res.status(500).json({ error: true, message: err.message });
  }
});

// Toggle Pause / Resume on a Recurring Task Creator
app.put('/api/cron/recurring-tasks/:id/toggle', authMiddleware, async (req, res) => {
  try {
    const rtId = Number(req.params.id);
    const [rows] = await pool.query('SELECT id, is_active, number_of_occurrences, completed_occurrences FROM recurring_tasks WHERE id = ?', [rtId]);
    if (!rows.length) return res.status(404).json({ error: true, message: 'Recurring rule not found' });
    const row = rows[0];
    const nextState = Number(row.is_active) === 1 ? 0 : 1;
    // If resuming a rule that had reached its max occurrence cap (e.g. 1/1), lift the cap to unlimited so it stays active
    const shouldClearCap = nextState === 1 && row.number_of_occurrences && Number(row.completed_occurrences || 0) >= Number(row.number_of_occurrences);
    if (shouldClearCap) {
      await pool.query('UPDATE recurring_tasks SET is_active = 1, number_of_occurrences = NULL, updated_at = NOW() WHERE id = ?', [rtId]);
    } else {
      await pool.query('UPDATE recurring_tasks SET is_active = ?, updated_at = NOW() WHERE id = ?', [nextState, rtId]);
    }
    addCronLog('RECURRING', `${nextState ? 'Resumed' : 'Paused'} recurring rule #${rtId}${shouldClearCap ? ' (switched to Unlimited)' : ''}`);
    res.json({
      error: false,
      is_active: nextState,
      message: nextState
        ? (shouldClearCap ? 'Auto-recurring creator resumed (set to Unlimited occurrences)' : 'Auto-recurring creator resumed')
        : 'Auto-recurring creator paused'
    });
  } catch (err) {
    res.status(500).json({ error: true, message: err.message });
  }
});

// 1-Click Enable Auto-Recurring Task Creator on an existing task (e.g. from a Reminder-only task)
app.post('/api/cron/recurring-tasks/quick-enable', authMiddleware, async (req, res) => {
  try {
    const { task_id, frequency = 'daily' } = req.body;
    const tid = Number(task_id);
    if (!tid) return res.status(400).json({ error: true, message: 'task_id is required' });
    const allowedFreq = ['daily', 'weekly', 'monthly', 'yearly'].includes(String(frequency).toLowerCase())
      ? String(frequency).toLowerCase()
      : 'daily';
    const [existing] = await pool.query('SELECT id FROM recurring_tasks WHERE task_id = ? LIMIT 1', [tid]);
    const todayStr = getLocalDateStr();
    if (existing.length) {
      await pool.query(
        'UPDATE recurring_tasks SET frequency = ?, is_active = 1, number_of_occurrences = NULL, updated_at = NOW() WHERE id = ?',
        [allowedFreq, existing[0].id]
      );
    } else {
      await pool.query(
        `INSERT INTO recurring_tasks (task_id, frequency, starts_from, number_of_occurrences, completed_occurrences, last_created_at, is_active, created_at, updated_at)
         VALUES (?, ?, ?, NULL, 1, NOW(), 1, NOW(), NOW())`,
        [tid, allowedFreq, todayStr]
      );
    }
    addCronLog('RECURRING', `Enabled ${allowedFreq.toUpperCase()} auto-recurring task creator for Task #${tid}`);
    res.json({ error: false, message: `Auto-Create (${allowedFreq.toUpperCase()}) enabled! Next occurrence will auto-generate automatically.` });
  } catch (err) {
    res.status(500).json({ error: true, message: err.message });
  }
});

app.post('/api/cron/run-now', authMiddleware, async (req, res) => {
  const summary = await runAutomatedCronJobs(true);
  res.json({
    error: false,
    message: `Cron executed: ${summary.recurringCreated} recurring task(s), ${summary.recurringMeetingsCreated || 0} recurring meeting(s), ${summary.remindersSent} reminder(s), ${summary.meetingAlerts} meeting alert(s)`,
    summary,
    cronState
  });
});

// Manually trigger the NEXT occurrence of a specific recurring task rule immediately (for verification / early scheduling)
app.post('/api/cron/recurring-tasks/:id/spawn-now', authMiddleware, async (req, res) => {
  try {
    const rtId = Number(req.params.id);
    const [rows] = await pool.query(`
      SELECT rt.*, t.title, t.description, t.workspace_id, t.project_id, t.status_id, t.priority_id,
             t.start_date, t.due_date, t.billing_type, t.client_can_discuss, t.created_by, t.note
      FROM recurring_tasks rt
      JOIN tasks t ON t.id = rt.task_id
      WHERE rt.id = ? LIMIT 1
    `, [rtId]);
    if (!rows.length) {
      return res.status(404).json({ error: true, message: 'Recurring task rule not found' });
    }
    const rt = rows[0];
    const calCfg = await getHolidayCalendarConfig();
    const nextDate = computeNextRecurringSlotDate({
      frequency: rt.frequency,
      last_generated_date: rt.last_created_at ? String(rt.last_created_at).substring(0, 10) : getLocalDateStr(),
      starts_from: rt.starts_from ? String(rt.starts_from).substring(0, 10) : getLocalDateStr()
    }, calCfg.pause_recurring_tasks ? calCfg : null);
    const spawned = await spawnRecurringTaskOccurrence(rt, nextDate);
    cronState.recurringProcessed++;
    addCronLog('MANUAL_SPAWN', `Generated next ${rt.frequency} occurrence of "${rt.title}" (#${spawned.newTaskId}) for ${spawned.newStartDate}${spawned.slotLabel}`);
    res.json({
      error: false,
      message: `Created next occurrence (#${spawned.newTaskId}) for ${spawned.newStartDate}${spawned.slotLabel} & notified assigned team`,
      spawned
    });
  } catch (err) {
    res.status(500).json({ error: true, message: err.message });
  }
});

// Manual Instant Broadcast / Ping Team Members by Email & In-App Notification
app.post('/api/notifications/send', authMiddleware, async (req, res) => {
  try {
    const { subject, message, user_ids = [], send_email = true } = req.body;
    if (!subject || !message || !user_ids.length) {
      return res.status(400).json({ error: true, message: 'Subject, message, and at least one recipient are required' });
    }
    const actorName = `${req.user.first_name} ${req.user.last_name}`.trim();
    const result = await notifyUsersAndSendEmail({
      workspace_id: req.user.default_workspace_id || 5,
      from_user_id: req.user.id,
      type: 'task',
      type_id: 0,
      action: 'executive_notice',
      title: subject,
      message,
      emailSubject: `📢 [Executive Notice] ${subject}`,
      emailHtml: `
        <p>Message from <strong>${actorName}</strong> (Task Manager):</p>
        <div style="background: #f8fafc; padding: 16px; border-left: 4px solid #2563eb; margin: 14px 0;">
          <p style="margin: 0; white-space: pre-line;">${message}</p>
        </div>
      `,
      user_ids,
      send_email: Boolean(send_email)
    });
    res.json({
      error: false,
      message: `Notified ${result.notified} user(s) and sent ${result.emailed} email(s)`
    });
  } catch (err) {
    res.status(500).json({ error: true, message: err.message });
  }
});

// ==========================================
// 8. USERS, CLIENTS, ROLES & WORKSPACES
// ==========================================
app.post('/api/users', authMiddleware, async (req, res) => {
  const canCreate = req.user.isAdminOrHasAllDataAccess || req.user.permissions.includes('create_users');
  if (!canCreate) {
    return res.status(403).json({ error: true, message: 'You do not have permission to create users.' });
  }

  const newBreaks = req.body.breaks === undefined ? null : parseRecurringBreakList(req.body.breaks);
  if (newBreaks?.error) return res.status(400).json({ error: true, message: newBreaks.error });

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const {
      first_name,
      last_name,
      email,
      password,
      phone,
      role_id,
      status = 1,
      workspace_ids = []
    } = req.body;

    if (!first_name || !last_name || !email || !password || !role_id) {
      return res.status(400).json({ error: true, message: 'First name, last name, email, password, and role are required' });
    }

    const [dup] = await conn.query('SELECT id FROM users WHERE email = ? LIMIT 1', [email.trim()]);
    if (dup.length) {
      await conn.rollback();
      return res.status(400).json({ error: true, message: 'A user with this email already exists' });
    }

    const hashed = await hashLaravelPassword(password);
    const defaultWs = Array.isArray(workspace_ids) && workspace_ids.length ? Number(workspace_ids[0]) : (req.user.default_workspace_id || 5);

    const [insertRes] = await conn.query(`
      INSERT INTO users
        (first_name, last_name, email, password, phone, photo, status, email_verified_at, default_workspace_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'photos/no-image.jpg', ?, NOW(), ?, NOW(), NOW())
    `, [
      first_name.trim(),
      last_name.trim(),
      email.trim(),
      hashed,
      phone || null,
      status ? 1 : 0,
      defaultWs
    ]);

    const newUserId = insertRes.insertId;

    await conn.query(`
      INSERT INTO model_has_roles (role_id, model_type, model_id)
      VALUES (?, 'App\\\\Models\\\\User', ?)
    `, [Number(role_id), newUserId]);

    const wsIds = Array.isArray(workspace_ids) && workspace_ids.length
      ? [...new Set(workspace_ids.map(Number).filter(Boolean))]
      : [defaultWs];
    if (wsIds.length > 0) {
      await conn.query('INSERT INTO user_workspace (workspace_id, user_id) VALUES ?', [wsIds.map(wid => [wid, newUserId])]);
    }

    await conn.commit();

    let breakWarning = '';
    if (newBreaks?.values.length) {
      try {
        await saveRecurringBreaks(newUserId, newBreaks.values);
      } catch (breakErr) {
        console.error('[Save Breaks Error]:', breakErr);
        breakWarning = ' Break times could not be saved — please edit the member and add them again.';
      }
    }

    // Send Welcome & Login Credentials Email to the newly added user
    let emailSent = false;
    try {
      const mailSetup = await getEmailTransporter();
      if (mailSetup) {
        const [[roleRow]] = await pool.query('SELECT name FROM roles WHERE id = ? LIMIT 1', [Number(role_id)]);
        const [wsRows] = wsIds.length
          ? await pool.query('SELECT title FROM workspaces WHERE id IN (?)', [wsIds])
          : [[]];
        const roleLabel = roleRow ? roleRow.name : 'Team Member';
        const wsLabel = wsRows.map(w => w.title).join(', ') || 'Default Workspace';
        const loginUrl = `${req.headers['x-forwarded-proto'] || req.protocol}://${req.get('host')}`;
        const creatorName = `${req.user.first_name || ''} ${req.user.last_name || ''}`.trim() || 'Admin';

        await mailSetup.transporter.sendMail({
          from: `"${mailSetup.companyTitle}" <${mailSetup.fromAddress}>`,
          to: email.trim(),
          subject: `👋 Welcome to ${mailSetup.companyTitle} — Your Account Details`,
          html: `
            <div style="font-family: Arial, sans-serif; max-width: 580px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 12px; overflow: hidden;">
              <div style="background: #1d4ed8; color: #ffffff; padding: 18px 24px;">
                <h2 style="margin: 0; font-size: 18px;">Welcome to ${mailSetup.companyTitle}</h2>
              </div>
              <div style="padding: 24px; color: #334155; font-size: 14px; line-height: 1.6;">
                <p style="margin-top: 0;">Hi <strong>${first_name.trim()}</strong>,</p>
                <p><strong>${creatorName}</strong> has added you to <strong>${mailSetup.companyTitle}</strong>. Here are your account details to get started:</p>
                <div style="background: #f8fafc; padding: 16px; border-left: 4px solid #2563eb; border-radius: 6px; margin: 16px 0;">
                  <p style="margin: 0 0 6px 0;"><strong>Login URL:</strong> <a href="${loginUrl}" style="color: #2563eb;">${loginUrl}</a></p>
                  <p style="margin: 0 0 6px 0;"><strong>Email:</strong> ${email.trim()}</p>
                  <p style="margin: 0 0 6px 0;"><strong>Temporary Password:</strong> <code>${password}</code></p>
                  <p style="margin: 0 0 6px 0;"><strong>Role:</strong> ${roleLabel}</p>
                  <p style="margin: 0;"><strong>Workspace(s):</strong> ${wsLabel}</p>
                </div>
                <p style="font-size: 12px; color: #64748b; margin-bottom: 0;">Tip: You can change your password anytime using the <strong>Forgot Password</strong> option on the login screen.</p>
              </div>
            </div>
          `
        });
        emailSent = true;
        cronState.emailsDispatched++;
        addCronLog('EMAIL', `Sent welcome & credentials email to new user ${email.trim()}`);
      }
    } catch (mailErr) {
      addCronLog('ERROR', `Failed to send welcome email to ${email.trim()}: ${mailErr.message}`);
    }

    res.json({
      error: false,
      emailSent,
      message: (emailSent
        ? `User created & welcome email sent to ${email.trim()}`
        : 'User created (SMTP email not sent — check Email Settings)') + breakWarning,
      id: newUserId
    });
  } catch (err) {
    console.error('[DB Transaction Error]:', err);
    await conn.rollback();
    res.status(500).json({ error: true, message: err.message });
  } finally {
    conn.release();
  }
});

app.put('/api/users/:id', authMiddleware, async (req, res) => {
  const canEdit = req.user.isAdminOrHasAllDataAccess || req.user.permissions.includes('edit_users');
  if (!canEdit) {
    return res.status(403).json({ error: true, message: 'You do not have permission to edit users.' });
  }

  const newBreaks = req.body.breaks === undefined ? null : parseRecurringBreakList(req.body.breaks);
  if (newBreaks?.error) return res.status(400).json({ error: true, message: newBreaks.error });

  const targetUserId = Number(req.params.id);
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const { first_name, last_name, email, password, phone, role_id, status, workspace_ids } = req.body;

    if (password && password.trim().length >= 6) {
      const hashed = await hashLaravelPassword(password.trim());
      await conn.query('UPDATE users SET password = ? WHERE id = ?', [hashed, targetUserId]);
    }

    await conn.query(`
      UPDATE users
      SET first_name = COALESCE(?, first_name),
          last_name = COALESCE(?, last_name),
          email = COALESCE(?, email),
          phone = ?,
          status = COALESCE(?, status),
          updated_at = NOW()
      WHERE id = ?
    `, [
      first_name ? first_name.trim() : null,
      last_name ? last_name.trim() : null,
      email ? email.trim() : null,
      phone !== undefined ? (phone || null) : null,
      status !== undefined ? (status ? 1 : 0) : null,
      targetUserId
    ]);

    if (role_id) {
      await conn.query("DELETE FROM model_has_roles WHERE model_id = ? AND (model_type = 'App\\\\Models\\\\User' OR model_type LIKE '%User')", [targetUserId]);
      await conn.query("INSERT INTO model_has_roles (role_id, model_type, model_id) VALUES (?, 'App\\\\Models\\\\User', ?)", [Number(role_id), targetUserId]);
    }

    if (Array.isArray(workspace_ids)) {
      await conn.query('DELETE FROM user_workspace WHERE user_id = ?', [targetUserId]);
      const wsIds = [...new Set(workspace_ids.map(Number).filter(Boolean))];
      if (wsIds.length > 0) {
        await conn.query('INSERT INTO user_workspace (workspace_id, user_id) VALUES ?', [wsIds.map(wid => [wid, targetUserId])]);
      }
    }

    await conn.commit();

    let breakWarning = '';
    if (newBreaks) {
      try {
        await saveRecurringBreaks(targetUserId, newBreaks.values);
      } catch (breakErr) {
        console.error('[Save Breaks Error]:', breakErr);
        breakWarning = ', but break times could not be saved — please try again';
      }
    }
    res.json({ error: false, message: `User updated successfully${breakWarning}` });
  } catch (err) {
    console.error('[DB Transaction Error]:', err);
    await conn.rollback();
    res.status(500).json({ error: true, message: err.message });
  } finally {
    conn.release();
  }
});

app.post('/api/clients', authMiddleware, async (req, res) => {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const { first_name, last_name, company, email, phone, password, status = 1, workspace_ids = [] } = req.body;
    if (!first_name || !email) {
      return res.status(400).json({ error: true, message: 'First name and email are required' });
    }
    const hashed = await hashLaravelPassword(password || 'client123456');
    const defaultWs = Array.isArray(workspace_ids) && workspace_ids.length ? Number(workspace_ids[0]) : (req.user.default_workspace_id || 5);

    const [ins] = await conn.query(`
      INSERT INTO clients
        (workspace_id, first_name, last_name, company, email, phone, password, photo, status, internal_purpose, default_workspace_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'photos/no-image.jpg', ?, 0, ?, NOW(), NOW())
    `, [defaultWs, first_name.trim(), (last_name || '').trim(), company || null, email.trim(), phone || null, hashed, status ? 1 : 0, defaultWs]);

    const clientId = ins.insertId;
    const wsIds = Array.isArray(workspace_ids) && workspace_ids.length
      ? [...new Set(workspace_ids.map(Number).filter(Boolean))]
      : [defaultWs];
    if (wsIds.length > 0) {
      await conn.query('INSERT INTO client_workspace (workspace_id, client_id) VALUES ?', [wsIds.map(wid => [wid, clientId])]);
    }

    await conn.commit();
    res.json({ error: false, message: 'Client created successfully', id: clientId });
  } catch (err) {
    console.error('[DB Transaction Error]:', err);
    await conn.rollback();
    res.status(500).json({ error: true, message: err.message });
  } finally {
    conn.release();
  }
});

app.delete('/api/clients/:id', authMiddleware, async (req, res) => {
  try {
    const cid = Number(req.params.id);
    await pool.query('DELETE FROM client_workspace WHERE client_id = ?', [cid]);
    await pool.query('DELETE FROM client_project WHERE client_id = ?', [cid]);
    await pool.query('DELETE FROM clients WHERE id = ?', [cid]);
    res.json({ error: false, message: 'Client deleted' });
  } catch (err) {
    res.status(500).json({ error: true, message: err.message });
  }
});

app.post('/api/workspaces', authMiddleware, async (req, res) => {
  const canCreate = req.user.isAdminOrHasAllDataAccess || req.user.permissions.includes('create_workspaces');
  if (!canCreate) {
    return res.status(403).json({ error: true, message: 'You do not have permission to create workspaces.' });
  }

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const { title, is_primary = 0, user_ids = [] } = req.body;
    if (!title || !title.trim()) {
      return res.status(400).json({ error: true, message: 'Workspace title is required' });
    }

    if (is_primary) {
      await conn.query('UPDATE workspaces SET is_primary = 0');
    }

    const [insertRes] = await conn.query(`
      INSERT INTO workspaces (user_id, title, is_primary, created_at, updated_at)
      VALUES (?, ?, ?, NOW(), NOW())
    `, [req.user.id, title.trim(), is_primary ? 1 : 0]);

    const wsId = insertRes.insertId;
    const finalUsers = [...new Set([req.user.id, ...(Array.isArray(user_ids) ? user_ids.map(Number).filter(Boolean) : [])])];
    if (finalUsers.length > 0) {
      await conn.query('INSERT INTO user_workspace (workspace_id, user_id) VALUES ?', [finalUsers.map(uid => [wsId, uid])]);
    }

    await conn.commit();
    res.json({ error: false, message: 'Workspace created successfully', id: wsId });
  } catch (err) {
    console.error('[DB Transaction Error]:', err);
    await conn.rollback();
    res.status(500).json({ error: true, message: err.message });
  } finally {
    conn.release();
  }
});

// Edit Workspace (title, primary status, team members)
app.put('/api/workspaces/:id', authMiddleware, async (req, res) => {
  const canEdit = req.user.isStrictAdmin || req.user.permissions.includes('edit_workspaces');
  if (!canEdit) {
    return res.status(403).json({ error: true, message: 'You do not have permission to edit workspaces.' });
  }

  const wsId = Number(req.params.id);
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const { title, is_primary = 0, user_ids = [] } = req.body;
    if (!title || !title.trim()) {
      await conn.rollback();
      return res.status(400).json({ error: true, message: 'Workspace title is required' });
    }

    const [existing] = await conn.query('SELECT id FROM workspaces WHERE id = ? LIMIT 1', [wsId]);
    if (!existing.length) {
      await conn.rollback();
      return res.status(404).json({ error: true, message: 'Workspace not found' });
    }

    if (is_primary) {
      await conn.query('UPDATE workspaces SET is_primary = 0 WHERE id != ?', [wsId]);
    }

    await conn.query(
      'UPDATE workspaces SET title = ?, is_primary = ?, updated_at = NOW() WHERE id = ?',
      [title.trim(), is_primary ? 1 : 0, wsId]
    );

    if (Array.isArray(user_ids)) {
      await conn.query('DELETE FROM user_workspace WHERE workspace_id = ?', [wsId]);
      const finalUsers = [...new Set(user_ids.map(Number).filter(Boolean))];
      if (finalUsers.length > 0) {
        await conn.query('INSERT INTO user_workspace (workspace_id, user_id) VALUES ?', [finalUsers.map(uid => [wsId, uid])]);
      }
    }

    await conn.commit();
    res.json({ error: false, message: 'Workspace updated successfully', id: wsId });
  } catch (err) {
    console.error('[DB Transaction Error]:', err);
    await conn.rollback();
    res.status(500).json({ error: true, message: err.message });
  } finally {
    conn.release();
  }
});

// Schedule Workspace Deletion with 30-Day Safety Hold (Requires Password Verification)
app.post('/api/workspaces/:id/schedule-delete', authMiddleware, async (req, res) => {
  const canDelete = req.user.isStrictAdmin || req.user.permissions.includes('delete_workspaces');
  if (!canDelete) {
    return res.status(403).json({ error: true, message: 'Only Super Admin / Admin can delete workspaces.' });
  }
  try {
    const wsId = Number(req.params.id);
    const { password } = req.body;
    if (!password) {
      return res.status(400).json({ error: true, message: 'Your account password is required to delete a workspace.' });
    }

    const [uRows] = await pool.query('SELECT password FROM users WHERE id = ? LIMIT 1', [req.user.id]);
    if (!uRows.length || !(await verifyLaravelPassword(String(password), uRows[0].password))) {
      return res.status(401).json({ error: true, message: 'Incorrect password. Workspace deletion cancelled.' });
    }

    const [wsRows] = await pool.query(`
      SELECT w.id, w.title,
        (SELECT COUNT(*) FROM projects p WHERE p.workspace_id = w.id) AS projects_count,
        (SELECT COUNT(*) FROM tasks t WHERE t.workspace_id = w.id) AS tasks_count,
        (SELECT COUNT(*) FROM user_workspace uw WHERE uw.workspace_id = w.id) AS users_count
      FROM workspaces w WHERE w.id = ? LIMIT 1
    `, [wsId]);
    if (!wsRows.length) {
      return res.status(404).json({ error: true, message: 'Workspace not found' });
    }

    const pending = await getPendingWorkspaceDeletions();
    if (pending.some(x => Number(x.workspace_id) === wsId)) {
      return res.status(400).json({ error: true, message: 'This workspace is already in the 30-day deletion hold.' });
    }

    const now = new Date();
    const purgeDate = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);
    const actorName = `${req.user.first_name} ${req.user.last_name}`.trim();

    pending.push({
      workspace_id: wsId,
      title: wsRows[0].title,
      projects_count: Number(wsRows[0].projects_count || 0),
      tasks_count: Number(wsRows[0].tasks_count || 0),
      users_count: Number(wsRows[0].users_count || 0),
      requested_by_id: req.user.id,
      requested_by_name: actorName,
      requested_at: now.toISOString(),
      purge_at: purgeDate.toISOString()
    });
    await savePendingWorkspaceDeletions(pending);

    addCronLog('WS_HOLD', `${actorName} scheduled workspace "${wsRows[0].title}" (#${wsId}) for 30-day deletion hold (purges ${getLocalDateStr(purgeDate)})`);
    res.json({
      error: false,
      message: `Workspace "${wsRows[0].title}" moved to 30-day deletion hold. You can restore it anytime before ${getLocalDateStr(purgeDate)}.`
    });
  } catch (err) {
    res.status(500).json({ error: true, message: err.message });
  }
});

// Cancel Deletion & Restore Workspace from 30-Day Hold
app.post('/api/workspaces/:id/restore', authMiddleware, async (req, res) => {
  const canRestore = req.user.isStrictAdmin || req.user.permissions.includes('delete_workspaces');
  if (!canRestore) {
    return res.status(403).json({ error: true, message: 'Only Super Admin / Admin can restore workspaces.' });
  }
  try {
    const wsId = Number(req.params.id);
    const pending = await getPendingWorkspaceDeletions();
    const target = pending.find(x => Number(x.workspace_id) === wsId);
    if (!target) {
      return res.status(404).json({ error: true, message: 'Workspace is not in the deletion hold queue.' });
    }
    const updated = pending.filter(x => Number(x.workspace_id) !== wsId);
    await savePendingWorkspaceDeletions(updated);

    const actorName = `${req.user.first_name} ${req.user.last_name}`.trim();
    addCronLog('WS_RESTORE', `${actorName} stopped deletion and restored workspace "${target.title}" (#${wsId})`);
    res.json({
      error: false,
      message: `Deletion stopped! Workspace "${target.title}" has been restored with all its projects and tasks.`
    });
  } catch (err) {
    res.status(500).json({ error: true, message: err.message });
  }
});

// ==========================================
// 9. SYSTEM CONFIGURATION: STATUSES, PRIORITIES, TAGS, ROLES
// ==========================================
app.post('/api/statuses', authMiddleware, async (req, res) => {
  if (!req.user.isStrictAdmin && !req.user.permissions.includes('create_statuses')) {
    return res.status(403).json({ error: true, message: 'You do not have permission to create statuses.' });
  }
  try {
    const { title, color = 'secondary' } = req.body;
    if (!title) return res.status(400).json({ error: true, message: 'Status title is required' });
    const slug = slugify(title);
    const [ins] = await pool.query(
      'INSERT INTO statuses (title, slug, color, is_default, created_at, updated_at) VALUES (?, ?, ?, 0, NOW(), NOW())',
      [title.trim(), slug, color]
    );
    res.json({ error: false, message: 'Status created', id: ins.insertId });
  } catch (err) {
    res.status(500).json({ error: true, message: err.message });
  }
});

app.delete('/api/statuses/:id', authMiddleware, async (req, res) => {
  if (!req.user.isStrictAdmin && !req.user.permissions.includes('delete_statuses')) {
    return res.status(403).json({ error: true, message: 'You do not have permission to delete statuses.' });
  }
  try {
    const id = Number(req.params.id);
    const [[pCount], [tCount]] = await Promise.all([
      pool.query('SELECT COUNT(*) AS c FROM projects WHERE status_id = ?', [id]),
      pool.query('SELECT COUNT(*) AS c FROM tasks WHERE status_id = ?', [id])
    ]);
    if (pCount[0].c > 0 || tCount[0].c > 0) {
      return res.status(400).json({ error: true, message: 'Cannot delete status while projects or tasks are using it.' });
    }
    await pool.query('DELETE FROM statuses WHERE id = ?', [id]);
    res.json({ error: false, message: 'Status deleted' });
  } catch (err) {
    res.status(500).json({ error: true, message: err.message });
  }
});

app.post('/api/priorities', authMiddleware, async (req, res) => {
  if (!req.user.isStrictAdmin && !req.user.permissions.includes('create_priorities')) {
    return res.status(403).json({ error: true, message: 'You do not have permission to create priorities.' });
  }
  try {
    const { title, color = 'secondary' } = req.body;
    if (!title) return res.status(400).json({ error: true, message: 'Priority title is required' });
    const slug = slugify(title);
    const [ins] = await pool.query(
      'INSERT INTO priorities (title, slug, color, created_at, updated_at) VALUES (?, ?, ?, NOW(), NOW())',
      [title.trim(), slug, color]
    );
    res.json({ error: false, message: 'Priority created', id: ins.insertId });
  } catch (err) {
    res.status(500).json({ error: true, message: err.message });
  }
});

app.delete('/api/priorities/:id', authMiddleware, async (req, res) => {
  if (!req.user.isStrictAdmin && !req.user.permissions.includes('delete_priorities')) {
    return res.status(403).json({ error: true, message: 'You do not have permission to delete priorities.' });
  }
  try {
    const id = Number(req.params.id);
    await pool.query('UPDATE projects SET priority_id = NULL WHERE priority_id = ?', [id]);
    await pool.query('UPDATE tasks SET priority_id = NULL WHERE priority_id = ?', [id]);
    await pool.query('DELETE FROM priorities WHERE id = ?', [id]);
    res.json({ error: false, message: 'Priority deleted' });
  } catch (err) {
    res.status(500).json({ error: true, message: err.message });
  }
});

app.post('/api/tags', authMiddleware, async (req, res) => {
  if (!req.user.isStrictAdmin && !req.user.permissions.includes('create_tags')) {
    return res.status(403).json({ error: true, message: 'You do not have permission to create tags.' });
  }
  try {
    const { title, color = 'primary', workspace_id } = req.body;
    if (!title) return res.status(400).json({ error: true, message: 'Tag title is required' });
    const slug = slugify(title);
    const wsId = Number(workspace_id || req.user.default_workspace_id || 5);
    const [ins] = await pool.query(
      'INSERT INTO tags (workspace_id, title, slug, color, created_at, updated_at) VALUES (?, ?, ?, ?, NOW(), NOW())',
      [wsId, title.trim(), slug, color]
    );
    res.json({ error: false, message: 'Tag created', id: ins.insertId });
  } catch (err) {
    res.status(500).json({ error: true, message: err.message });
  }
});

app.delete('/api/tags/:id', authMiddleware, async (req, res) => {
  if (!req.user.isStrictAdmin && !req.user.permissions.includes('delete_tags')) {
    return res.status(403).json({ error: true, message: 'You do not have permission to delete tags.' });
  }
  try {
    const id = Number(req.params.id);
    await pool.query('DELETE FROM project_tag WHERE tag_id = ?', [id]);
    await pool.query('DELETE FROM tags WHERE id = ?', [id]);
    res.json({ error: false, message: 'Tag deleted' });
  } catch (err) {
    res.status(500).json({ error: true, message: err.message });
  }
});

app.post('/api/roles', authMiddleware, async (req, res) => {
  if (!req.user.isStrictAdmin) {
    return res.status(403).json({ error: true, message: 'Only Super Admin / Admin can manage roles' });
  }
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const { name, permission_ids = [] } = req.body;
    if (!name) return res.status(400).json({ error: true, message: 'Role name is required' });
    const [ins] = await conn.query(
      "INSERT INTO roles (name, guard_name, created_at, updated_at) VALUES (?, 'web', NOW(), NOW())",
      [name.trim()]
    );
    const roleId = ins.insertId;
    const pIds = [...new Set((permission_ids || []).map(Number).filter(Boolean))];
    if (pIds.length > 0) {
      await conn.query('INSERT INTO role_has_permissions (permission_id, role_id) VALUES ?', [pIds.map(pid => [pid, roleId])]);
    }
    await conn.commit();
    res.json({ error: false, message: 'Role created successfully', id: roleId });
  } catch (err) {
    console.error('[DB Transaction Error]:', err);
    await conn.rollback();
    res.status(500).json({ error: true, message: err.message });
  } finally {
    conn.release();
  }
});

app.put('/api/roles/:id', authMiddleware, async (req, res) => {
  if (!req.user.isStrictAdmin) {
    return res.status(403).json({ error: true, message: 'Only Super Admin / Admin can manage roles' });
  }
  const roleId = Number(req.params.id);
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const { name, permission_ids } = req.body;
    if (name) {
      await conn.query('UPDATE roles SET name = ?, updated_at = NOW() WHERE id = ?', [name.trim(), roleId]);
    }
    if (Array.isArray(permission_ids)) {
      await conn.query('DELETE FROM role_has_permissions WHERE role_id = ?', [roleId]);
      const pIds = [...new Set(permission_ids.map(Number).filter(Boolean))];
      if (pIds.length > 0) {
        await conn.query('INSERT INTO role_has_permissions (permission_id, role_id) VALUES ?', [pIds.map(pid => [pid, roleId])]);
      }
    }
    await conn.commit();
    res.json({ error: false, message: 'Role permissions updated' });
  } catch (err) {
    console.error('[DB Transaction Error]:', err);
    await conn.rollback();
    res.status(500).json({ error: true, message: err.message });
  } finally {
    conn.release();
  }
});

// ==========================================
// 10. CEO PERSONAL TODOS & LEAVE APPROVALS
// ==========================================
app.post('/api/todos', authMiddleware, async (req, res) => {
  try {
    const { title, priority = 'medium', workspace_id } = req.body;
    if (!title) return res.status(400).json({ error: true, message: 'Todo title is required' });
    const wsId = Number(workspace_id || req.user.default_workspace_id || 5);
    const [ins] = await pool.query(
      `INSERT INTO todos (workspace_id, title, priority, is_completed, creator_id, creator_type, created_at, updated_at)
       VALUES (?, ?, ?, 0, ?, 'App\\\\Models\\\\User', NOW(), NOW())`,
      [wsId, title.trim(), priority, req.user.id]
    );
    res.json({ error: false, message: 'Checklist item added', id: ins.insertId });
  } catch (err) {
    res.status(500).json({ error: true, message: err.message });
  }
});

app.put('/api/todos/:id/toggle', authMiddleware, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const [rows] = await pool.query('SELECT is_completed FROM todos WHERE id = ?', [id]);
    if (!rows.length) return res.status(404).json({ error: true, message: 'Todo not found' });
    const next = rows[0].is_completed ? 0 : 1;
    await pool.query('UPDATE todos SET is_completed = ?, updated_at = NOW() WHERE id = ?', [next, id]);
    res.json({ error: false, is_completed: next });
  } catch (err) {
    res.status(500).json({ error: true, message: err.message });
  }
});

app.delete('/api/todos/:id', authMiddleware, async (req, res) => {
  try {
    await pool.query('DELETE FROM todos WHERE id = ?', [Number(req.params.id)]);
    res.json({ error: false, message: 'Todo deleted' });
  } catch (err) {
    res.status(500).json({ error: true, message: err.message });
  }
});

app.put('/api/leaves/:id/status', authMiddleware, async (req, res) => {
  try {
    const { status } = req.body;
    await pool.query(
      'UPDATE leave_requests SET status = ?, action_by = ?, updated_at = NOW() WHERE id = ?',
      [status, req.user.id, Number(req.params.id)]
    );
    res.json({ error: false, message: `Leave request ${status}` });
  } catch (err) {
    res.status(500).json({ error: true, message: err.message });
  }
});

// ==========================================
// 11. REAL-TIME IN-APP NOTIFICATIONS & CLICK REDIRECTS
// ==========================================
app.get('/api/notifications', authMiddleware, async (req, res) => {
  try {
    const [notifications] = await pool.query(`
      SELECT
        n.id, n.workspace_id, n.from_id, n.type, n.type_id, n.action, n.title, n.message, n.created_at,
        nu.read_at,
        CONCAT(u.first_name, ' ', u.last_name) AS sender_name
      FROM notification_user nu
      JOIN notifications n ON n.id = nu.notification_id
      LEFT JOIN users u ON CONCAT('u_', u.id) = n.from_id
      WHERE nu.user_id = ?
      ORDER BY n.id DESC
      LIMIT 40
    `, [req.user.id]);

    const [[unreadRow]] = await pool.query(
      'SELECT COUNT(*) AS unread_count FROM notification_user WHERE user_id = ? AND read_at IS NULL',
      [req.user.id]
    );

    res.json({
      error: false,
      unreadCount: Number(unreadRow?.unread_count || 0),
      notifications
    });
  } catch (err) {
    res.status(500).json({ error: true, message: err.message });
  }
});

app.put('/api/notifications/:id/read', authMiddleware, async (req, res) => {
  try {
    await pool.query(
      'UPDATE notification_user SET read_at = NOW() WHERE notification_id = ? AND user_id = ?',
      [Number(req.params.id), req.user.id]
    );
    res.json({ error: false });
  } catch (err) {
    res.status(500).json({ error: true, message: err.message });
  }
});

app.put('/api/notifications/read-all', authMiddleware, async (req, res) => {
  try {
    await pool.query(
      'UPDATE notification_user SET read_at = NOW() WHERE user_id = ? AND read_at IS NULL',
      [req.user.id]
    );
    res.json({ error: false, message: 'All notifications marked as read' });
  } catch (err) {
    res.status(500).json({ error: true, message: err.message });
  }
});

// ==========================================
// 12. TASK & PROJECT COMMENTS WITH @TAGGING & AUTO-NOTIFICATION
// ==========================================
app.get('/api/comments', authMiddleware, async (req, res) => {
  try {
    const { type, id } = req.query; // type = 'task' | 'project'
    const modelLike = type === 'project' ? '%Project' : '%Task';
    const [comments] = await pool.query(`
      SELECT
        c.*,
        u.first_name, u.last_name, u.email, u.photo,
        CONCAT(u.first_name, ' ', u.last_name) AS author_name
      FROM comments c
      LEFT JOIN users u ON u.id = c.commenter_id
      WHERE c.commentable_id = ? AND c.commentable_type LIKE ? AND c.deleted_at IS NULL
      ORDER BY c.id ASC
    `, [Number(id), modelLike]);

    res.json({ error: false, comments });
  } catch (err) {
    res.status(500).json({ error: true, message: err.message });
  }
});

app.post('/api/comments', authMiddleware, async (req, res) => {
  try {
    const { type, id, content, mentioned_user_ids = [], send_email = true } = req.body;
    if (!type || !id || !content || !String(content).trim()) {
      return res.status(400).json({ error: true, message: 'Comment content is required' });
    }

    const entityId = Number(id);
    const isProject = type === 'project';
    const commentableType = isProject ? 'App\\Models\\Project' : 'App\\Models\\Task';

    let entityTitle = `${type} #${entityId}`;
    let workspaceId = req.user.default_workspace_id || 5;
    if (isProject) {
      const [pRows] = await pool.query('SELECT title, workspace_id FROM projects WHERE id = ?', [entityId]);
      if (pRows.length) {
        entityTitle = pRows[0].title;
        workspaceId = pRows[0].workspace_id;
      }
    } else {
      const [tRows] = await pool.query('SELECT title, workspace_id FROM tasks WHERE id = ?', [entityId]);
      if (tRows.length) {
        entityTitle = tRows[0].title;
        workspaceId = tRows[0].workspace_id;
      }
    }

    const cleanContent = `<p>${String(content).trim()}</p>`;
    const [ins] = await pool.query(`
      INSERT INTO comments (parent_id, commenter_id, commenter_type, commentable_type, commentable_id, content, created_at, updated_at)
      VALUES (NULL, ?, 'App\\\\Models\\\\User', ?, ?, ?, NOW(), NOW())
    `, [req.user.id, commentableType, entityId, cleanContent]);

    const commentId = ins.insertId;

    // Also parse @FirstName or @FullName mentions from the comment text automatically
    const [allUsers] = await pool.query('SELECT id, first_name, last_name FROM users WHERE status = 1');
    const detectedIds = new Set((mentioned_user_ids || []).map(Number).filter(Boolean));
    const lowerText = String(content).toLowerCase();
    for (const u of allUsers) {
      const fn = (u.first_name || '').toLowerCase();
      const full = `${u.first_name || ''} ${u.last_name || ''}`.trim().toLowerCase();
      if ((fn && lowerText.includes(`@${fn}`)) || (full && lowerText.includes(`@${full}`))) {
        detectedIds.add(Number(u.id));
      }
    }

    const taggedIds = [...detectedIds];
    const actorName = `${req.user.first_name} ${req.user.last_name}`.trim();

    if (taggedIds.length > 0) {
      const notifType = isProject ? 'project_comment_mention' : 'task_comment_mention';
      await notifyUsersAndSendEmail({
        workspace_id: workspaceId,
        from_user_id: req.user.id,
        type: notifType,
        type_id: entityId,
        action: 'mentioned',
        title: `You were tagged in ${isProject ? 'Project' : 'Task'}: ${entityTitle}`,
        message: `${actorName} tagged you in ${isProject ? 'Project' : 'Task'} "${entityTitle}": "${String(content).trim().substring(0, 140)}"`,
        emailSubject: `💬 ${actorName} tagged you in ${isProject ? 'Project' : 'Task'}: ${entityTitle}`,
        emailHtml: `
          <p><strong>${actorName}</strong> tagged you in a comment on ${isProject ? 'Project' : 'Task'} <strong>${entityTitle} (#${entityId})</strong>:</p>
          <div style="background: #f8fafc; padding: 16px; border-left: 4px solid #2563eb; margin: 14px 0;">
            <p style="margin: 0; white-space: pre-line;">${String(content).trim()}</p>
          </div>
          <p style="font-size: 13px;">Open the dashboard and click your notification bell to jump directly to this discussion.</p>
        `,
        user_ids: taggedIds,
        send_email: Boolean(send_email)
      });
    }

    res.json({
      error: false,
      message: taggedIds.length > 0 ? `Comment posted and ${taggedIds.length} tagged member(s) notified` : 'Comment posted',
      id: commentId,
      taggedCount: taggedIds.length
    });
  } catch (err) {
    console.error('Comment post error:', err);
    res.status(500).json({ error: true, message: err.message });
  }
});

app.delete('/api/comments/:id', authMiddleware, async (req, res) => {
  try {
    const cid = Number(req.params.id);
    const [rows] = await pool.query('SELECT commenter_id FROM comments WHERE id = ?', [cid]);
    if (!rows.length) return res.status(404).json({ error: true, message: 'Comment not found' });
    if (!req.user.isAdminOrHasAllDataAccess && Number(rows[0].commenter_id) !== Number(req.user.id)) {
      return res.status(403).json({ error: true, message: 'You can only delete your own comments' });
    }
    await pool.query('DELETE FROM comments WHERE id = ?', [cid]);
    res.json({ error: false, message: 'Comment deleted' });
  } catch (err) {
    res.status(500).json({ error: true, message: err.message });
  }
});

// ==========================================
// 13. EMAIL SETTINGS (ADMIN & SUPERADMIN ONLY)
// ==========================================
app.get('/api/email-settings', authMiddleware, async (req, res) => {
  if (!req.user.isStrictAdmin) {
    return res.status(403).json({ error: true, message: 'Only Super Admin and Admin can view or modify Email Settings.' });
  }
  try {
    const [rows] = await pool.query("SELECT value FROM settings WHERE variable = 'email_settings' LIMIT 1");
    let config = {
      email: '',
      password: '',
      smtp_host: 'smtp.gmail.com',
      smtp_port: '587',
      email_content_type: 'html',
      smtp_encryption: 'tls'
    };
    if (rows.length && rows[0].value) {
      try { config = { ...config, ...JSON.parse(rows[0].value) }; } catch (e) {}
    }
    res.json({ error: false, emailSettings: config });
  } catch (err) {
    res.status(500).json({ error: true, message: err.message });
  }
});

app.put('/api/email-settings', authMiddleware, async (req, res) => {
  if (!req.user.isStrictAdmin) {
    return res.status(403).json({ error: true, message: 'Only Super Admin and Admin can modify Email Settings.' });
  }
  try {
    const { email, password, smtp_host, smtp_port, smtp_encryption, email_content_type } = req.body;
    if (!email || !smtp_host || !smtp_port) {
      return res.status(400).json({ error: true, message: 'SMTP Host, Port, and Email are required' });
    }

    const [existingRows] = await pool.query("SELECT value FROM settings WHERE variable = 'email_settings' LIMIT 1");
    let existing = {};
    if (existingRows.length && existingRows[0].value) {
      try { existing = JSON.parse(existingRows[0].value); } catch (e) {}
    }

    const newSettings = {
      email: email.trim(),
      password: password && password.trim() !== '' ? password.trim() : (existing.password || ''),
      smtp_host: smtp_host.trim(),
      smtp_port: String(smtp_port).trim(),
      email_content_type: email_content_type || 'html',
      smtp_encryption: smtp_encryption || 'tls'
    };

    const jsonStr = JSON.stringify(newSettings);
    if (existingRows.length) {
      await pool.query("UPDATE settings SET value = ?, updated_at = NOW() WHERE variable = 'email_settings'", [jsonStr]);
    } else {
      await pool.query("INSERT INTO settings (variable, value, created_at, updated_at) VALUES ('email_settings', ?, NOW(), NOW())", [jsonStr]);
    }

    addCronLog('SMTP_CONFIG', `Admin ${req.user.email} updated SMTP Email Settings (${newSettings.email} @ ${newSettings.smtp_host}:${newSettings.smtp_port})`);
    res.json({ error: false, message: 'Email settings saved and synced with Laravel database' });
  } catch (err) {
    res.status(500).json({ error: true, message: err.message });
  }
});

app.post('/api/email-settings/test', authMiddleware, async (req, res) => {
  if (!req.user.isStrictAdmin) {
    return res.status(403).json({ error: true, message: 'Only Super Admin and Admin can test Email Settings.' });
  }
  try {
    const testTo = req.body.to_email || req.user.email;
    const mailSetup = await getEmailTransporter();
    if (!mailSetup) {
      return res.status(400).json({ error: true, message: 'SMTP settings are incomplete. Please save valid SMTP settings first.' });
    }
    const branding = await getEmailBranding();
    const testDetailCard = buildExecutiveDetailTable([
      { label: 'Brand', value: branding.brand_name, bold: true },
      { label: 'Theme Colors', value: `Header ${branding.header_bg} &bull; Accent ${branding.accent_color}` },
      { label: 'Recipient', value: testTo },
      { label: 'Status', value: 'SMTP delivery & branded template verified', bold: true }
    ], { accentColor: branding.accent_color, headerBg: branding.header_bg });

    await mailSetup.transporter.sendMail({
      from: `"${branding.brand_name || mailSetup.companyTitle}" <${mailSetup.fromAddress}>`,
      to: testTo,
      subject: `${branding.brand_name} — Branded Email Preview & SMTP Verification`,
      html: renderBrandedEmailHtml({
        branding,
        recipientName: `${req.user.first_name || ''} ${req.user.last_name || ''}`.trim() || testTo,
        greeting: 'Dear',
        badgeLabel: 'BRANDED PREVIEW',
        bodyHtml: `
          <p style="margin:0 0 8px 0;color:#4a443a;">Your executive email template and SMTP configuration are live and verified. All outgoing meeting invitations, reminders, and workspace updates will use this exact corporate style.</p>
          ${testDetailCard}
        `
      })
    });
    res.json({ error: false, message: `Test email successfully sent to ${testTo}` });
  } catch (err) {
    res.status(500).json({ error: true, message: `SMTP Error: ${err.message}` });
  }
});

// ==========================================
// OPENWA WHATSAPP SETTINGS (Super Admin & Admin Only)
// ==========================================
app.get('/api/whatsapp-settings', authMiddleware, async (req, res) => {
  if (!req.user.isStrictAdmin) {
    return res.status(403).json({ error: true, message: 'Only Super Admin and Admin can view or modify WhatsApp Settings.' });
  }
  try {
    const cfg = await getOpenWaSettings();
    res.json({
      error: false,
      whatsappSettings: {
        enabled: cfg.enabled,
        base_url: cfg.base_url,
        session_id: cfg.session_id,
        api_key: cfg.api_key ? `••••${cfg.api_key.slice(-6)}` : '',
        has_api_key: Boolean(cfg.api_key),
        default_country_code: cfg.default_country_code,
        events: cfg.events
      }
    });
  } catch (err) {
    res.status(500).json({ error: true, message: err.message });
  }
});

app.put('/api/whatsapp-settings', authMiddleware, async (req, res) => {
  if (!req.user.isStrictAdmin) {
    return res.status(403).json({ error: true, message: 'Only Super Admin and Admin can modify WhatsApp Settings.' });
  }
  try {
    const saved = await saveOpenWaSettings(req.body || {});
    addCronLog('WHATSAPP', `Updated OpenWA settings (${saved.enabled ? 'ENABLED' : 'DISABLED'} • ${saved.base_url})`);
    res.json({
      error: false,
      message: saved.enabled ? 'OpenWA WhatsApp notifications saved & enabled!' : 'OpenWA WhatsApp settings saved (currently disabled).',
      whatsappSettings: {
        enabled: saved.enabled,
        base_url: saved.base_url,
        session_id: saved.session_id,
        api_key: saved.api_key ? `••••${saved.api_key.slice(-6)}` : '',
        has_api_key: Boolean(saved.api_key),
        default_country_code: saved.default_country_code,
        events: saved.events
      }
    });
  } catch (err) {
    res.status(500).json({ error: true, message: err.message });
  }
});

app.post('/api/whatsapp-settings/test', authMiddleware, async (req, res) => {
  if (!req.user.isStrictAdmin) {
    return res.status(403).json({ error: true, message: 'Only Super Admin and Admin can test WhatsApp Settings.' });
  }
  try {
    const phone = String(req.body?.phone || req.user.phone || '').trim();
    if (!phone) {
      return res.status(400).json({ error: true, message: 'Please enter a test phone number (e.g. 971551651588).' });
    }
    const text = String(req.body?.text || '✅ OpenWA Test Message from Task Manager — WhatsApp notifications are connected and working!').trim();
    const result = await sendOpenWaText({
      phone,
      text,
      idempotencyKey: `tm_test_${Date.now()}`
    });
    if (!result.ok) {
      return res.status(400).json({ error: true, message: `OpenWA Error (${result.status || 'network'}): ${result.error}` });
    }
    cronState.whatsappDispatched++;
    addCronLog('WHATSAPP', `Sent test WhatsApp message to ${result.chatId}`);
    res.json({
      error: false,
      message: `Test WhatsApp message sent to ${result.chatId}!`,
      messageId: result.messageId
    });
  } catch (err) {
    res.status(500).json({ error: true, message: err.message });
  }
});

// ==========================================
// External Google Calendar Appointments (Booked outside Task Manager)
app.get('/api/schedule/external-events', authMiddleware, async (req, res) => {
  try {
    const start = req.query.start || getLocalDateStr();
    const end = req.query.end || addDaysToDateStr(start, 6);
    const forceRefresh = req.query.refresh === '1';
    const events = await fetchExternalGoogleCalendarEvents(start, end, forceRefresh);
    res.json({ error: false, events });
  } catch (err) {
    res.status(500).json({ error: true, message: err.message });
  }
});

// ==========================================
// TEAM MEMBER BREAKS (Regular weekly breaks + manual one-day breaks)
// ==========================================
app.get('/api/breaks', authMiddleware, async (req, res) => {
  try {
    const userId = Number(req.query.user_id || req.user.id);
    if (!canManageBreaksFor(req.user, userId)) {
      return res.status(403).json({ error: true, message: 'You can only view your own breaks.' });
    }
    const today = getLocalDateStr();
    const breaks = (await readUserBreaks())
      .filter(b => Number(b.user_id) === userId && (b.kind === 'recurring' || b.date >= today))
      .sort((a, b) => a.kind === b.kind
        ? `${a.date || ''}${a.start_time}`.localeCompare(`${b.date || ''}${b.start_time}`)
        : (a.kind === 'recurring' ? -1 : 1));
    res.json({ error: false, breaks });
  } catch (err) {
    res.status(500).json({ error: true, message: err.message });
  }
});

app.post('/api/breaks', authMiddleware, async (req, res) => {
  try {
    const userId = Number(req.body?.user_id || req.user.id);
    if (!canManageBreaksFor(req.user, userId)) {
      return res.status(403).json({ error: true, message: 'You can only add breaks for yourself.' });
    }
    const kind = req.body?.kind === 'recurring' ? 'recurring' : 'once';
    const parsed = parseBreakInput(req.body, kind);
    if (parsed.error) return res.status(400).json({ error: true, message: parsed.error });
    if (kind === 'once' && parsed.value.date < getLocalDateStr()) {
      return res.status(400).json({ error: true, message: 'Cannot add a break on a past date.' });
    }
    const [[target]] = await pool.query('SELECT id FROM users WHERE id = ? LIMIT 1', [userId]);
    if (!target) return res.status(404).json({ error: true, message: 'User not found' });

    let limitReached = false;
    await updateUserBreaks(all => {
      limitReached = kind === 'recurring' &&
        all.filter(b => Number(b.user_id) === userId && b.kind === 'recurring').length >= 10;
      return limitReached ? all : [...all, { ...parsed.value, user_id: userId }];
    });
    if (limitReached) {
      return res.status(400).json({ error: true, message: 'A team member can have at most 10 regular breaks.' });
    }
    res.json({ error: false, message: 'Break added', id: parsed.value.id });
  } catch (err) {
    res.status(500).json({ error: true, message: err.message });
  }
});

app.put('/api/breaks/:id', authMiddleware, async (req, res) => {
  try {
    const breakId = String(req.params.id);
    const existing = (await readUserBreaks()).find(b => b.id === breakId);
    if (!existing) return res.status(404).json({ error: true, message: 'Break not found' });
    if (!canManageBreaksFor(req.user, existing.user_id)) {
      return res.status(403).json({ error: true, message: 'You can only edit your own breaks.' });
    }
    const kind = req.body?.kind === 'recurring' ? 'recurring' : 'once';
    const parsed = parseBreakInput(req.body, kind);
    if (parsed.error) return res.status(400).json({ error: true, message: parsed.error });
    if (kind === 'once' && parsed.value.date < getLocalDateStr()) {
      return res.status(400).json({ error: true, message: 'Cannot move a break to a past date.' });
    }

    let problem = null;
    await updateUserBreaks(all => {
      if (!all.some(b => b.id === breakId)) {
        problem = { status: 404, message: 'This break was removed or changed by someone else. Please reopen the list.' };
        return all;
      }
      const otherRecurring = all.filter(b => b.id !== breakId && Number(b.user_id) === Number(existing.user_id) && b.kind === 'recurring').length;
      if (kind === 'recurring' && otherRecurring >= 10) {
        problem = { status: 400, message: 'A team member can have at most 10 regular breaks.' };
        return all;
      }
      return all.map(b => (b.id === breakId ? { ...parsed.value, id: breakId, user_id: b.user_id } : b));
    });
    if (problem) return res.status(problem.status).json({ error: true, message: problem.message });
    res.json({ error: false, message: 'Break updated' });
  } catch (err) {
    res.status(500).json({ error: true, message: err.message });
  }
});

app.delete('/api/breaks/:id', authMiddleware, async (req, res) => {
  try {
    const breakId = String(req.params.id);
    const existing = (await readUserBreaks()).find(b => b.id === breakId);
    if (!existing) return res.status(404).json({ error: true, message: 'Break not found' });
    if (!canManageBreaksFor(req.user, existing.user_id)) {
      return res.status(403).json({ error: true, message: 'You can only remove your own breaks.' });
    }
    await updateUserBreaks(all => all.filter(b => b.id !== breakId));
    res.json({ error: false, message: 'Break removed' });
  } catch (err) {
    res.status(500).json({ error: true, message: err.message });
  }
});

// Breaks per day for the weekly meeting calendar: managers see the whole team, others only themselves
app.get('/api/schedule/breaks', authMiddleware, async (req, res) => {
  try {
    const isDate = d => /^\d{4}-\d{2}-\d{2}$/.test(String(d || ''));
    const start = isDate(req.query.start) ? req.query.start : getLocalDateStr();
    const end = isDate(req.query.end) ? req.query.end : addDaysToDateStr(start, 6);
    const workspaceId = (req.query.workspace_id && req.query.workspace_id !== 'all') ? Number(req.query.workspace_id) : null;
    const seesTeam = Boolean(req.user.isAdminOrHasAllDataAccess || req.user.permissions.includes('edit_users'));

    const allBreaks = await readUserBreaks();
    const ids = [...new Set(allBreaks.map(b => Number(b.user_id)))].filter(id => seesTeam || id === Number(req.user.id));
    if (!ids.length) return res.json({ error: false, days: {} });

    const [users] = await pool.query(`
      SELECT u.id, u.first_name, u.last_name FROM users u
      WHERE u.status = 1 AND u.id IN (?)
        ${workspaceId ? 'AND u.id IN (SELECT user_id FROM user_workspace WHERE workspace_id = ?)' : ''}
      ORDER BY u.first_name ASC
    `, workspaceId ? [ids, workspaceId] : [ids]);

    const calCfg = await getHolidayCalendarConfig();
    const days = {};
    for (let i = 0; i < 31; i++) {
      const dStr = addDaysToDateStr(start, i);
      if (dStr > end) break;
      const items = users.flatMap(u => getBreaksOnDate(allBreaks, u.id, dStr, calCfg, req.user)
        .map(b => ({ ...b, user_id: Number(u.id), user_name: `${u.first_name} ${u.last_name || ''}`.trim() })));
      if (items.length) days[dStr] = items.sort((a, b) => a.start_time.localeCompare(b.start_time));
    }
    res.json({ error: false, days });
  } catch (err) {
    res.status(500).json({ error: true, message: err.message });
  }
});

// ==========================================
// TEAM AVAILABILITY (FREE / BOOKED) & LIVE ICS FEED
// ==========================================
app.get('/api/schedule/availability', authMiddleware, async (req, res) => {
  try {
    const dateStr = (req.query.date && /^\d{4}-\d{2}-\d{2}$/.test(req.query.date))
      ? req.query.date
      : getLocalDateStr();
    const workspaceId = (req.query.workspace_id && req.query.workspace_id !== 'all') ? Number(req.query.workspace_id) : null;
    const heldWsIds = await getHeldWorkspaceIds();
    const heldCondM = heldWsIds.length ? `AND m.workspace_id NOT IN (${heldWsIds.join(',')})` : '';
    const heldCondT = heldWsIds.length ? `AND t.workspace_id NOT IN (${heldWsIds.join(',')})` : '';

    const [users] = await pool.query(`
      SELECT u.id, u.first_name, u.last_name, u.email, u.phone
      FROM users u
      WHERE u.status = 1
      ORDER BY u.first_name ASC
    `);

    const [meetings] = await pool.query(`
      SELECT m.id, m.title, m.start_date_time, m.end_date_time, m.workspace_id,
             GROUP_CONCAT(mu.user_id) AS user_ids
      FROM meetings m
      LEFT JOIN meeting_user mu ON mu.meeting_id = m.id
      WHERE DATE(m.start_date_time) = ?
        ${workspaceId ? 'AND m.workspace_id = ?' : ''}
        ${heldCondM}
      GROUP BY m.id
      ORDER BY m.start_date_time ASC
    `, workspaceId ? [dateStr, workspaceId] : [dateStr]);

    const [taskSlots] = await pool.query(`
      SELECT t.id, t.title, tte.start_time, tte.end_time, t.workspace_id,
             GROUP_CONCAT(DISTINCT tu.user_id) AS user_ids
      FROM task_time_entries tte
      JOIN tasks t ON t.id = tte.task_id
      LEFT JOIN task_user tu ON tu.task_id = t.id
      WHERE tte.entry_date = ?
        AND tte.start_time IS NOT NULL AND tte.end_time IS NOT NULL
        ${workspaceId ? 'AND t.workspace_id = ?' : ''}
        ${heldCondT}
      GROUP BY t.id, tte.id
      ORDER BY tte.start_time ASC
    `, workspaceId ? [dateStr, workspaceId] : [dateStr]);

    const gcalCfg = await getGoogleCalendarSettings();
    const googleConnected = Boolean(gcalCfg.enabled && gcalCfg.refresh_token);
    const [googleBusyByEmail, externalGcalEventsAvail] = googleConnected
      ? await Promise.all([
          queryGoogleFreeBusy(dateStr, users.map(u => u.email)),
          fetchExternalGoogleCalendarEvents(dateStr, dateStr, false)
        ])
      : [{}, []];

    const calCfg = await getHolidayCalendarConfig();
    const offDayInfo = getOffDayInfo(dateStr, calCfg);
    const govStoreAvail = await getMeetingGovernanceStore();
    const projectedAvailMeetings = projectRecurringMeetingsForRange({
      rules: govStoreAvail.recurringRules || [],
      records: govStoreAvail.records,
      rangeStart: dateStr,
      rangeEnd: dateStr,
      existingMeetings: meetings,
      calCfg,
      filterWorkspaceId: workspaceId || null,
      heldWsIds
    });
    const allAvailMeetings = [...meetings, ...projectedAvailMeetings];
    const allBreaks = await readUserBreaks();

    const schedule = users.map(u => {
      const uid = Number(u.id);
      const blocks = [];

      allAvailMeetings.forEach(m => {
        const uIds = m.user_ids ? String(m.user_ids).split(',').map(Number) : [];
        if (uIds.includes(uid)) {
          blocks.push({
            type: 'meeting',
            id: m.id,
            title: m.title,
            start_time: String(m.start_date_time).substring(11, 16),
            end_time: String(m.end_date_time).substring(11, 16)
          });
        }
      });

      // Include external Google Calendar appointments (with real titles!) matched by user email or calendar owner
      const uEmailLower = String(u.email || '').trim().toLowerCase();
      externalGcalEventsAvail.forEach(ev => {
        if (ev.is_all_day) return;
        const matched = (uEmailLower && (ev.attendee_emails.includes(uEmailLower) || ev.organizer_email === uEmailLower)) ||
          (ev.attendee_emails.length === 0 && uEmailLower && uEmailLower === ev.connected_email);
        if (matched) {
          blocks.push({
            type: 'google',
            id: ev.id,
            title: `📅 ${ev.title} (External)`,
            start_time: ev.start_time,
            end_time: ev.end_time
          });
        }
      });

      taskSlots.forEach(t => {
        const uIds = t.user_ids ? String(t.user_ids).split(',').map(Number) : [];
        if (uIds.includes(uid)) {
          blocks.push({
            type: 'task',
            id: t.id,
            title: t.title,
            start_time: String(t.start_time).substring(0, 5),
            end_time: String(t.end_time).substring(0, 5)
          });
        }
      });

      const gBusy = googleBusyByEmail[(u.email || '').toLowerCase()] || [];
      gBusy.forEach((gb, idx) => {
        // Avoid duplicating a block that already matches a Task Manager meeting exact slot
        const dup = blocks.some(b => b.start_time === gb.start_time && b.end_time === gb.end_time);
        if (!dup) {
          blocks.push({
            type: 'google',
            id: `g_${idx}`,
            title: 'Booked in Google Calendar',
            start_time: gb.start_time,
            end_time: gb.end_time
          });
        }
      });

      blocks.push(...getBreaksOnDate(allBreaks, uid, dateStr, calCfg, req.user));

      blocks.sort((a, b) => a.start_time.localeCompare(b.start_time));
      return {
        user_id: uid,
        name: `${u.first_name} ${u.last_name || ''}`.trim(),
        email: u.email,
        blocks
      };
    });

    const baseOrigin = `${req.headers['x-forwarded-proto'] || req.protocol}://${req.get('host')}`;
    const myToken = makeUserFeedToken(req.user.id, gcalCfg.feed_secret);
    const companyToken = makeUserFeedToken('all', gcalCfg.feed_secret);

    res.json({
      error: false,
      date: dateStr,
      offDayInfo,
      googleConnected,
      preventDoubleBooking: Boolean(calCfg.prevent_double_booking),
      meetingBufferMinutes: Number(calCfg.meeting_buffer_minutes || 0),
      myFeedUrl: `${baseOrigin}/api/calendar/feed/user-${req.user.id}/${myToken}.ics`,
      companyFeedUrl: `${baseOrigin}/api/calendar/feed/company/${companyToken}.ics`,
      schedule
    });
  } catch (err) {
    res.status(500).json({ error: true, message: err.message });
  }
});

// Suggest the Earliest Common Free Slot (9:00 AM – 7:00 PM UAE) for All Selected Attendees (Skipping Off-Days & Holidays)
app.post('/api/schedule/suggest-slot', authMiddleware, async (req, res) => {
  try {
    const {
      date = getLocalDateStr(),
      duration_minutes = 60,
      user_ids = [],
      exclude_meeting_id = null
    } = req.body || {};

    const dur = Math.max(15, Math.min(240, Number(duration_minutes) || 60));
    const uids = [...new Set((Array.isArray(user_ids) ? user_ids : []).map(Number).filter(Boolean))];
    const calCfg = await getHolidayCalendarConfig();
    const buffer = Number(calCfg.meeting_buffer_minutes || 0);
    const todayStr = getLocalDateStr();
    const nowMins = hhmmToMins(getLocalTimeStr().substring(0, 5));

    let searchDate = /^\d{4}-\d{2}-\d{2}$/.test(String(date)) ? String(date) : todayStr;
    for (let dayOffset = 0; dayOffset < 10; dayOffset++) {
      const checkDate = dayOffset === 0 ? searchDate : addDaysToDateStr(searchDate, dayOffset);
      if (getOffDayInfo(checkDate, calCfg).isOff) continue;

      const startHourMin = (checkDate === todayStr) ? Math.max(9 * 60, Math.ceil(nowMins / 30) * 30) : 9 * 60;
      const endOfDayMin = 19 * 60; // 7:00 PM UAE

      for (let slotStart = startHourMin; slotStart + dur <= endOfDayMin; slotStart += 30) {
        const sStr = minsToHhmm(slotStart);
        const eStr = minsToHhmm(slotStart + dur);
        const conflicts = await findScheduleConflicts({
          date: checkDate,
          startTime: sStr,
          endTime: eStr,
          userIds: uids,
          excludeMeetingId: exclude_meeting_id,
          bufferMinutes: buffer,
          viewer: req.user
        });
        if (conflicts.length === 0) {
          return res.json({
            error: false,
            found: true,
            date: checkDate,
            start_time: sStr,
            end_time: eStr,
            message: `Found common free slot: ${checkDate} (${formatTime12h(sStr)} – ${formatTime12h(eStr)})`
          });
        }
      }
    }

    res.json({
      error: false,
      found: false,
      message: 'No common free slot found in the next 10 working days for all selected attendees.'
    });
  } catch (err) {
    res.status(500).json({ error: true, message: err.message });
  }
});

// HR User-Wise Calendar API (Supports Weekly, Monthly, and Yearly Views)
app.get('/api/schedule/user-calendar', authMiddleware, async (req, res) => {
  try {
    const targetUserId = Number(req.query.user_id || req.user.id);
    const view = ['daily', 'weekly', 'monthly', 'yearly'].includes(String(req.query.view || '').toLowerCase())
      ? String(req.query.view).toLowerCase()
      : 'weekly';
    const todayStr = getLocalDateStr();
    const anchorStr = (req.query.anchor_date && /^\d{4}-\d{2}-\d{2}$/.test(req.query.anchor_date))
      ? req.query.anchor_date
      : ((req.query.week_start && /^\d{4}-\d{2}-\d{2}$/.test(req.query.week_start)) ? req.query.week_start : todayStr);

    let rangeStart = anchorStr;
    let rangeEnd = anchorStr;
    if (view === 'daily') {
      rangeStart = anchorStr;
      rangeEnd = anchorStr;
    } else if (view === 'weekly') {
      const dt = new Date(anchorStr + 'T12:00:00Z');
      const dow = dt.getUTCDay();
      dt.setUTCDate(dt.getUTCDate() + (dow === 0 ? -6 : 1 - dow));
      rangeStart = dt.toISOString().substring(0, 10);
      rangeEnd = addDaysToDateStr(rangeStart, 6);
    } else if (view === 'monthly') {
      const [yr, mo] = anchorStr.split('-').map(Number);
      const lastDay = new Date(Date.UTC(yr, mo, 0)).getUTCDate();
      rangeStart = `${yr}-${String(mo).padStart(2, '0')}-01`;
      rangeEnd = `${yr}-${String(mo).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;
    } else {
      const yr = Number(anchorStr.split('-')[0]);
      rangeStart = `${yr}-01-01`;
      rangeEnd = `${yr}-12-31`;
    }

    const [[userRow]] = await pool.query(`
      SELECT u.id, u.first_name, u.last_name, u.email, u.phone,
             GROUP_CONCAT(DISTINCT r.name SEPARATOR ', ') AS role_names
      FROM users u
      LEFT JOIN model_has_roles mhr ON mhr.model_id = u.id AND mhr.model_type LIKE '%User'
      LEFT JOIN roles r ON r.id = mhr.role_id
      WHERE u.id = ?
      GROUP BY u.id
    `, [targetUserId]);

    if (!userRow) {
      return res.status(404).json({ error: true, message: 'User not found' });
    }

    const heldWsIds = await getHeldWorkspaceIds();
    const heldCondM = heldWsIds.length ? `AND m.workspace_id NOT IN (${heldWsIds.join(',')})` : '';
    const heldCondT = heldWsIds.length ? `AND t.workspace_id NOT IN (${heldWsIds.join(',')})` : '';

    const [
      [meetings],
      [taskSlots],
      [dueTasks],
      [leaves]
    ] = await Promise.all([
      pool.query(`
        SELECT m.id, m.title, m.start_date_time, m.end_date_time, m.workspace_id,
               (SELECT COUNT(*) FROM meeting_user mu2 WHERE mu2.meeting_id = m.id) AS participants_count
        FROM meetings m
        JOIN meeting_user mu ON mu.meeting_id = m.id
        WHERE mu.user_id = ?
          AND DATE(m.start_date_time) BETWEEN ? AND ?
          ${heldCondM}
        ORDER BY m.start_date_time ASC
      `, [targetUserId, rangeStart, rangeEnd]),
      pool.query(`
        SELECT t.id, t.title, t.completion_percentage, p.title AS project_title, s.title AS status_title,
               tte.entry_date, tte.start_time, tte.end_time
        FROM task_time_entries tte
        JOIN tasks t ON t.id = tte.task_id
        JOIN task_user tu ON tu.task_id = t.id
        LEFT JOIN projects p ON p.id = t.project_id
        LEFT JOIN statuses s ON s.id = t.status_id
        WHERE tu.user_id = ?
          AND tte.entry_date BETWEEN ? AND ?
          AND tte.start_time IS NOT NULL AND tte.end_time IS NOT NULL
          ${heldCondT}
        ORDER BY tte.entry_date ASC, tte.start_time ASC
      `, [targetUserId, rangeStart, rangeEnd]),
      pool.query(`
        SELECT t.id, t.title, t.due_date, t.completion_percentage, p.title AS project_title, s.title AS status_title
        FROM tasks t
        JOIN task_user tu ON tu.task_id = t.id
        LEFT JOIN projects p ON p.id = t.project_id
        LEFT JOIN statuses s ON s.id = t.status_id
        WHERE tu.user_id = ?
          AND t.due_date IS NOT NULL
          AND DATE(t.due_date) BETWEEN ? AND ?
          ${heldCondT}
        ORDER BY t.due_date ASC
      `, [targetUserId, rangeStart, rangeEnd]),
      pool.query(`
        SELECT id, from_date, to_date, reason, status
        FROM leave_requests
        WHERE user_id = ?
          AND LOWER(COALESCE(status, '')) = 'approved'
          AND DATE(from_date) <= ? AND DATE(to_date) >= ?
      `, [targetUserId, rangeEnd, rangeStart]).catch(() => [[]])
    ]);

    const calCfg = await getHolidayCalendarConfig();
    const govStoreCal = await getMeetingGovernanceStore();
    const projectedCalMeetings = projectRecurringMeetingsForRange({
      rules: govStoreCal.recurringRules || [],
      records: govStoreCal.records,
      rangeStart,
      rangeEnd,
      existingMeetings: meetings,
      calCfg,
      filterUserId: targetUserId,
      heldWsIds
    });

    // Also pull external Google Calendar appointments for this user (for day/week/month views)
    let externalCalMeetings = [];
    if (view !== 'yearly') {
      const extAll = await fetchExternalGoogleCalendarEvents(rangeStart, rangeEnd, false);
      const targetEmailLower = String(userRow.email || '').trim().toLowerCase();
      externalCalMeetings = extAll
        .filter(ev => {
          if (ev.is_all_day) return false;
          if (targetEmailLower && (ev.attendee_emails.includes(targetEmailLower) || ev.organizer_email === targetEmailLower)) return true;
          if (ev.attendee_emails.length === 0 && targetEmailLower && targetEmailLower === ev.connected_email) return true;
          return false;
        })
        .map(ev => ({
          id: ev.id,
          is_external_gcal: true,
          title: `📅 ${ev.title} (External)`,
          start_date_time: ev.start_date_time,
          end_date_time: ev.end_date_time,
          participants_count: ev.attendees.length || 1
        }));
    }

    const allMeetingsForCal = [...meetings, ...projectedCalMeetings, ...externalCalMeetings];
    const userPayload = {
      id: userRow.id,
      name: `${userRow.first_name} ${userRow.last_name || ''}`.trim(),
      email: userRow.email,
      phone: userRow.phone,
      role: userRow.role_names || 'Team Member'
    };

    const allBreaks = await readUserBreaks();

    // Index items by date string for O(1) lookup across day / week / month / year
    const meetingsByDate = {};
    allMeetingsForCal.forEach(m => {
      const d = String(m.start_date_time).substring(0, 10);
      (meetingsByDate[d] = meetingsByDate[d] || []).push(m);
    });
    const slotsByDate = {};
    taskSlots.forEach(t => {
      const d = String(t.entry_date).substring(0, 10);
      (slotsByDate[d] = slotsByDate[d] || []).push(t);
    });
    const dueByDate = {};
    dueTasks.forEach(t => {
      const d = String(t.due_date).substring(0, 10);
      (dueByDate[d] = dueByDate[d] || []).push(t);
    });

    const isLeaveOn = (dStr) => (leaves || []).find(lv => {
      const f = String(lv.from_date || '').substring(0, 10);
      const t = String(lv.to_date || '').substring(0, 10);
      return dStr >= f && dStr <= t;
    });

    // YEARLY VIEW: 12 monthly rollups
    if (view === 'yearly') {
      const yr = Number(rangeStart.split('-')[0]);
      const monthNames = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
      const months = [];
      let totalMeetings = 0;
      let totalTasks = 0;
      let totalBookedMins = 0;
      let totalBreakMins = 0;
      let totalWorkDays = 0;
      let totalLeaveDays = 0;

      for (let mIdx = 0; mIdx < 12; mIdx++) {
        const daysInMo = new Date(Date.UTC(yr, mIdx + 1, 0)).getUTCDate();
        let mMeetings = 0;
        let mTasks = 0;
        let mDueTasks = 0;
        let mBookedMins = 0;
        let mWorkDays = 0;
        let mLeaveDays = 0;
        let mHolidays = 0;
        let mBusyDays = 0;
        let mBreakMins = 0;

        for (let day = 1; day <= daysInMo; day++) {
          const dStr = `${yr}-${String(mIdx + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
          const off = getOffDayInfo(dStr, calCfg);
          const lv = isLeaveOn(dStr);
          if (lv) mLeaveDays++;
          else if (off.isOff) { if (off.type === 'holiday') mHolidays++; }
          else mWorkDays++;

          const dM = meetingsByDate[dStr] || [];
          const dS = slotsByDate[dStr] || [];
          const dD = dueByDate[dStr] || [];
          if (dM.length || dS.length) mBusyDays++;
          dM.forEach(m => {
            mMeetings++;
            mBookedMins += Math.max(15, hhmmToMins(String(m.end_date_time).substring(11, 16)) - hhmmToMins(String(m.start_date_time).substring(11, 16)));
          });
          dS.forEach(t => {
            mTasks++;
            mBookedMins += Math.max(15, hhmmToMins(String(t.end_time).substring(0, 5)) - hhmmToMins(String(t.start_time).substring(0, 5)));
          });
          mDueTasks += dD.length;
          if (!lv && !off.isOff) {
            mBreakMins += countFreeBreakMinutes(getBreaksOnDate(allBreaks, targetUserId, dStr, calCfg, req.user), [
              ...dM.map(m => [String(m.start_date_time).substring(11, 16), String(m.end_date_time).substring(11, 16)]),
              ...dS.map(t => [String(t.start_time).substring(0, 5), String(t.end_time).substring(0, 5)])
            ]);
          }
        }

        totalMeetings += mMeetings;
        totalTasks += mTasks;
        totalBookedMins += mBookedMins;
        totalBreakMins += mBreakMins;
        totalWorkDays += mWorkDays;
        totalLeaveDays += mLeaveDays;

        const mWorkHrs = mWorkDays * 10;
        const mBookedHrs = Math.round((mBookedMins / 60) * 10) / 10;
        const mFreeHrs = Math.max(0, Math.round((mWorkHrs - mBookedHrs - mBreakMins / 60) * 10) / 10);
        const mUtil = mWorkHrs > 0 ? Math.min(100, Math.round((mBookedHrs / mWorkHrs) * 100)) : 0;

        months.push({
          month: `${yr}-${String(mIdx + 1).padStart(2, '0')}`,
          name: monthNames[mIdx],
          meetings: mMeetings,
          tasks: mTasks,
          dueTasks: mDueTasks,
          bookedHours: mBookedHrs,
          freeHours: mFreeHrs,
          utilizationPct: mUtil,
          leaveDays: mLeaveDays,
          holidays: mHolidays,
          busyDays: mBusyDays,
          workingDays: mWorkDays
        });
      }

      const yrWorkHrs = totalWorkDays * 10;
      const yrBookedHrs = Math.round((totalBookedMins / 60) * 10) / 10;
      const yrFreeHrs = Math.max(0, Math.round((yrWorkHrs - yrBookedHrs - totalBreakMins / 60) * 10) / 10);
      return res.json({
        error: false,
        view: 'yearly',
        year: yr,
        weekStart: rangeStart,
        weekEnd: rangeEnd,
        user: userPayload,
        summary: {
          totalMeetings,
          totalTasks,
          bookedHours: yrBookedHrs,
          freeHours: yrFreeHrs,
          utilizationPct: yrWorkHrs > 0 ? Math.min(100, Math.round((yrBookedHrs / yrWorkHrs) * 100)) : 0,
          leaveDaysCount: totalLeaveDays
        },
        months
      });
    }

    // WEEKLY or MONTHLY VIEW: per-day breakdown
    const days = [];
    let totalMeetings = 0;
    let totalTasks = 0;
    let bookedMinutes = 0;
    let breakMinutes = 0;
    let workingDaysCount = 0;
    let leaveDaysCount = 0;

    const totalDays = view === 'daily'
      ? 1
      : (view === 'weekly'
        ? 7
        : new Date(Date.UTC(Number(rangeStart.split('-')[0]), Number(rangeStart.split('-')[1]), 0)).getUTCDate());

    for (let i = 0; i < totalDays; i++) {
      const dStr = addDaysToDateStr(rangeStart, i);
      const offInfo = getOffDayInfo(dStr, calCfg);
      const leaveObj = isLeaveOn(dStr);
      const dayBlocks = [];
      let dayBookedMins = 0;

      (meetingsByDate[dStr] || []).forEach(m => {
        const st = String(m.start_date_time).substring(11, 16);
        const en = String(m.end_date_time).substring(11, 16);
        const dur = Math.max(15, hhmmToMins(en) - hhmmToMins(st));
        bookedMinutes += dur;
        dayBookedMins += dur;
        totalMeetings++;
        dayBlocks.push({
          type: 'meeting',
          id: m.id,
          title: m.title,
          start_time: st,
          end_time: en,
          subtitle: `${m.participants_count || 1} attendee(s)`
        });
      });

      const slottedTaskIds = new Set();
      (slotsByDate[dStr] || []).forEach(t => {
        slottedTaskIds.add(Number(t.id));
        const st = String(t.start_time).substring(0, 5);
        const en = String(t.end_time).substring(0, 5);
        const dur = Math.max(15, hhmmToMins(en) - hhmmToMins(st));
        bookedMinutes += dur;
        dayBookedMins += dur;
        totalTasks++;
        dayBlocks.push({
          type: 'task',
          id: t.id,
          title: t.title,
          start_time: st,
          end_time: en,
          subtitle: t.project_title || t.status_title || 'Task',
          completion: Number(t.completion_percentage || 0)
        });
      });

      const allDayTasks = (dueByDate[dStr] || [])
        .filter(t => !slottedTaskIds.has(Number(t.id)))
        .map(t => ({
          id: t.id,
          title: t.title,
          project_title: t.project_title || '',
          status_title: t.status_title || '',
          completion: Number(t.completion_percentage || 0)
        }));

      if (!leaveObj) {
        const dayBreaks = getBreaksOnDate(allBreaks, targetUserId, dStr, calCfg, req.user);
        if (!offInfo.isOff) breakMinutes += countFreeBreakMinutes(dayBreaks, dayBlocks.map(b => [b.start_time, b.end_time]));
        dayBlocks.push(...dayBreaks);
      }

      if (leaveObj) leaveDaysCount++;
      else if (!offInfo.isOff) workingDaysCount++;

      dayBlocks.sort((a, b) => a.start_time.localeCompare(b.start_time));
      days.push({
        date: dStr,
        isToday: dStr === todayStr,
        offInfo,
        leave: leaveObj ? { reason: leaveObj.reason || 'Approved Leave' } : null,
        bookedHours: Math.round((dayBookedMins / 60) * 10) / 10,
        blocks: dayBlocks,
        allDayTasks
      });
    }

    const totalWorkHours = workingDaysCount * 10;
    const bookedHours = Math.round((bookedMinutes / 60) * 10) / 10;
    const freeHours = Math.max(0, Math.round((totalWorkHours - bookedHours - breakMinutes / 60) * 10) / 10);
    const utilizationPct = totalWorkHours > 0 ? Math.min(100, Math.round((bookedHours / totalWorkHours) * 100)) : 0;

    res.json({
      error: false,
      view,
      weekStart: rangeStart,
      weekEnd: rangeEnd,
      user: userPayload,
      canManageBreaks: canManageBreaksFor(req.user, targetUserId),
      summary: {
        totalMeetings,
        totalTasks,
        bookedHours,
        freeHours,
        utilizationPct,
        leaveDaysCount
      },
      days
    });
  } catch (err) {
    res.status(500).json({ error: true, message: err.message });
  }
});

// Public Tokenized Live ICS Calendar Feed (Subscribe in Google Calendar, Outlook, Zoho, or Apple Calendar)
app.get('/api/calendar/feed/:scope/:token.ics', async (req, res) => {
  try {
    const scope = String(req.params.scope || '');
    const token = String(req.params.token || '');
    const gcalCfg = await getGoogleCalendarSettings();
    let userIdFilter = null;

    if (scope === 'company') {
      const expected = makeUserFeedToken('all', gcalCfg.feed_secret);
      if (token !== expected) return res.status(403).send('Invalid calendar feed token');
    } else if (scope.startsWith('user-')) {
      const uid = Number(scope.replace('user-', ''));
      const expected = makeUserFeedToken(uid, gcalCfg.feed_secret);
      if (!uid || token !== expected) return res.status(403).send('Invalid calendar feed token');
      userIdFilter = uid;
    } else {
      return res.status(400).send('Invalid feed scope');
    }

    const fromDate = addDaysToDateStr(getLocalDateStr(), -14);
    const [meetings] = await pool.query(`
      SELECT m.id, m.title, m.start_date_time, m.end_date_time
      FROM meetings m
      WHERE DATE(m.start_date_time) >= ?
        ${userIdFilter ? 'AND m.id IN (SELECT meeting_id FROM meeting_user WHERE user_id = ?)' : ''}
      ORDER BY m.start_date_time ASC
      LIMIT 200
    `, userIdFilter ? [fromDate, userIdFilter] : [fromDate]);

    const [tasks] = await pool.query(`
      SELECT t.id, t.title, tte.entry_date, tte.start_time, tte.end_time
      FROM task_time_entries tte
      JOIN tasks t ON t.id = tte.task_id
      WHERE tte.entry_date >= ?
        AND tte.start_time IS NOT NULL AND tte.end_time IS NOT NULL
        ${userIdFilter ? 'AND t.id IN (SELECT task_id FROM task_user WHERE user_id = ?)' : ''}
      ORDER BY tte.entry_date ASC, tte.start_time ASC
      LIMIT 200
    `, userIdFilter ? [fromDate, userIdFilter] : [fromDate]);

    const dtStamp = new Date().toISOString().replace(/[-:]/g, '').split('.')[0] + 'Z';
    const esc = (s) => String(s || '').replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\n/g, '\\n');
    const lines = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//Task Manager//UAE Team Schedule//EN',
      'CALSCALE:GREGORIAN',
      'X-WR-CALNAME:Task Manager Schedule (UAE)',
      `X-WR-TIMEZONE:${APP_TIMEZONE}`
    ];

    const { records: feedRecords } = await getMeetingGovernanceStore();
    meetings.filter(m => feedRecords[m.id]?.status !== 'cancelled').forEach(m => {
      const d = String(m.start_date_time).substring(0, 10).replace(/-/g, '');
      const st = String(m.start_date_time).substring(11, 16).replace(/:/g, '') + '00';
      const en = String(m.end_date_time).substring(11, 16).replace(/:/g, '') + '00';
      lines.push(
        'BEGIN:VEVENT',
        `UID:meeting-${m.id}@taskmanager.docman.ae`,
        `DTSTAMP:${dtStamp}`,
        `DTSTART;TZID=${APP_TIMEZONE}:${d}T${st}`,
        `DTEND;TZID=${APP_TIMEZONE}:${d}T${en}`,
        `SUMMARY:${esc('📅 ' + m.title)}`,
        'STATUS:CONFIRMED',
        'END:VEVENT'
      );
    });

    tasks.forEach(t => {
      const d = String(t.entry_date).substring(0, 10).replace(/-/g, '');
      const st = String(t.start_time).substring(0, 5).replace(/:/g, '') + '00';
      const en = String(t.end_time).substring(0, 5).replace(/:/g, '') + '00';
      lines.push(
        'BEGIN:VEVENT',
        `UID:task-${t.id}-${d}@taskmanager.docman.ae`,
        `DTSTAMP:${dtStamp}`,
        `DTSTART;TZID=${APP_TIMEZONE}:${d}T${st}`,
        `DTEND;TZID=${APP_TIMEZONE}:${d}T${en}`,
        `SUMMARY:${esc('🕒 ' + t.title)}`,
        'STATUS:CONFIRMED',
        'END:VEVENT'
      );
    });

    // Breaks for the next 30 days: no alarm, shown as free
    if (gcalCfg.sync_breaks) {
      const today = getLocalDateStr();
      const calCfg = await getHolidayCalendarConfig();
      const allBreaks = await readUserBreaks();
      const breakUserIds = [...new Set(allBreaks.map(b => Number(b.user_id)))].filter(id => !userIdFilter || id === userIdFilter);
      const [breakUsers] = breakUserIds.length
        ? await pool.query('SELECT id, first_name, last_name FROM users WHERE status = 1 AND id IN (?)', [breakUserIds])
        : [[]];
      for (const u of breakUsers) {
        for (let i = 0; i < 30; i++) {
          const date = addDaysToDateStr(today, i);
          getBreaksOnDate(allBreaks, u.id, date, calCfg, null).forEach(b => {
            const d = date.replace(/-/g, '');
            lines.push(
              'BEGIN:VEVENT',
              `UID:break-${u.id}-${d}-${b.start_time.replace(':', '')}-${b.end_time.replace(':', '')}@taskmanager.docman.ae`,
              `DTSTAMP:${dtStamp}`,
              `DTSTART;TZID=${APP_TIMEZONE}:${d}T${b.start_time.replace(':', '')}00`,
              `DTEND;TZID=${APP_TIMEZONE}:${d}T${b.end_time.replace(':', '')}00`,
              `SUMMARY:${esc(userIdFilter ? '☕ Break' : `☕ ${`${u.first_name || ''} ${u.last_name || ''}`.trim()} – Break`)}`,
              'TRANSP:TRANSPARENT',
              'STATUS:CONFIRMED',
              'END:VEVENT'
            );
          });
        }
      }
    }

    lines.push('END:VCALENDAR');
    res.setHeader('Content-Type', 'text/calendar; charset=utf-8');
    res.setHeader('Content-Disposition', 'inline; filename="task-manager-schedule.ics"');
    res.send(lines.join('\r\n'));
  } catch (err) {
    res.status(500).send(err.message);
  }
});

// ==========================================
// GOOGLE CALENDAR API ADMIN SETTINGS & OAUTH2
// ==========================================
app.get('/api/google-calendar/settings', authMiddleware, async (req, res) => {
  if (!req.user.isStrictAdmin) {
    return res.status(403).json({ error: true, message: 'Only Super Admin and Admin can configure Google Calendar.' });
  }
  try {
    const cfg = await getGoogleCalendarSettings();
    const baseOrigin = `${req.headers['x-forwarded-proto'] || req.protocol}://${req.get('host')}`;
    res.json({
      error: false,
      googleCalendarSettings: {
        enabled: cfg.enabled,
        client_id: cfg.client_id,
        client_secret: cfg.client_secret ? `••••${cfg.client_secret.slice(-6)}` : '',
        has_client_secret: Boolean(cfg.client_secret),
        calendar_id: cfg.calendar_id || 'primary',
        connected: Boolean(cfg.refresh_token),
        connected_email: cfg.connected_email || '',
        sync_meetings: cfg.sync_meetings,
        sync_breaks: cfg.sync_breaks,
        sync_tasks: cfg.sync_tasks,
        show_external_events: cfg.show_external_events,
        remind_external_events: cfg.remind_external_events,
        remind_external_guests: cfg.remind_external_guests,
        redirect_uri: `${baseOrigin}/api/google-calendar/callback`,
        company_feed_url: `${baseOrigin}/api/calendar/feed/company/${makeUserFeedToken('all', cfg.feed_secret)}.ics`
      }
    });
  } catch (err) {
    res.status(500).json({ error: true, message: err.message });
  }
});

app.put('/api/google-calendar/settings', authMiddleware, async (req, res) => {
  if (!req.user.isStrictAdmin) {
    return res.status(403).json({ error: true, message: 'Only Super Admin and Admin can modify Google Calendar Settings.' });
  }
  try {
    const saved = await saveGoogleCalendarSettings(req.body || {});
    syncBreaksToGoogle(true);
    addCronLog('GCAL', `Saved Google Calendar settings (${saved.enabled ? 'ENABLED' : 'DISABLED'} • Calendar: ${saved.calendar_id})`);
    res.json({ error: false, message: 'Google Calendar settings saved!' });
  } catch (err) {
    res.status(500).json({ error: true, message: err.message });
  }
});

app.get('/api/google-calendar/auth-url', authMiddleware, async (req, res) => {
  if (!req.user.isStrictAdmin) {
    return res.status(403).json({ error: true, message: 'Only Super Admin and Admin can connect Google Calendar.' });
  }
  try {
    const cfg = await getGoogleCalendarSettings();
    if (!cfg.client_id || !cfg.client_secret) {
      return res.status(400).json({ error: true, message: 'Please save your Google Client ID and Client Secret first.' });
    }
    const baseOrigin = `${req.headers['x-forwarded-proto'] || req.protocol}://${req.get('host')}`;
    const redirectUri = `${baseOrigin}/api/google-calendar/callback`;
    const stateToken = jwt.sign({ uid: req.user.id, purpose: 'gcal_oauth' }, JWT_SECRET, { expiresIn: '15m' });
    const params = new URLSearchParams({
      client_id: cfg.client_id,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: 'https://www.googleapis.com/auth/calendar https://www.googleapis.com/auth/userinfo.email',
      access_type: 'offline',
      prompt: 'consent',
      state: stateToken
    });
    res.json({ error: false, authUrl: `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}` });
  } catch (err) {
    res.status(500).json({ error: true, message: err.message });
  }
});

app.get('/api/google-calendar/callback', async (req, res) => {
  try {
    const { code, state: stateToken, error: gErr } = req.query;
    if (gErr) return res.redirect(`/?gcal_error=${encodeURIComponent(String(gErr))}`);
    if (!code || !stateToken) return res.redirect('/?gcal_error=missing_code');
    const decoded = jwt.verify(String(stateToken), JWT_SECRET);
    if (decoded.purpose !== 'gcal_oauth') return res.redirect('/?gcal_error=invalid_state');

    const cfg = await getGoogleCalendarSettings();
    const baseOrigin = `${req.headers['x-forwarded-proto'] || req.protocol}://${req.get('host')}`;
    const redirectUri = `${baseOrigin}/api/google-calendar/callback`;

    const tokenResp = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code: String(code),
        client_id: cfg.client_id,
        client_secret: cfg.client_secret,
        redirect_uri: redirectUri,
        grant_type: 'authorization_code'
      })
    });
    const tokenData = await tokenResp.json();
    if (!tokenResp.ok || !tokenData.access_token) {
      return res.redirect(`/?gcal_error=${encodeURIComponent(tokenData.error_description || 'token_exchange_failed')}`);
    }

    let connectedEmail = cfg.connected_email || '';
    try {
      const uiResp = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
        headers: { Authorization: `Bearer ${tokenData.access_token}` }
      });
      const ui = await uiResp.json();
      if (ui && ui.email) connectedEmail = ui.email;
    } catch { /* ignore */ }

    await saveGoogleCalendarSettings({
      enabled: true,
      access_token: tokenData.access_token,
      refresh_token: tokenData.refresh_token || cfg.refresh_token,
      token_expiry: Date.now() + (Number(tokenData.expires_in || 3500) * 1000),
      connected_email: connectedEmail
    });
    addCronLog('GCAL', `Connected Google Calendar (${connectedEmail || 'Authorized'})`);
    res.redirect('/?gcal_connected=1');
  } catch (err) {
    res.redirect(`/?gcal_error=${encodeURIComponent(err.message)}`);
  }
});

app.post('/api/google-calendar/disconnect', authMiddleware, async (req, res) => {
  if (!req.user.isStrictAdmin) return res.status(403).json({ error: true, message: 'Admin only.' });
  await saveGoogleCalendarSettings({ enabled: false, access_token: '', refresh_token: '', token_expiry: 0, connected_email: '' });
  res.json({ error: false, message: 'Google Calendar disconnected.' });
});

// Share Connected Company Google Calendar with All Active Team Members (Read-Only Reader Role)
app.post('/api/google-calendar/share-team', authMiddleware, async (req, res) => {
  if (!req.user.isStrictAdmin) return res.status(403).json({ error: true, message: 'Admin only.' });
  try {
    const cfg = await getGoogleCalendarSettings();
    const token = await getValidGoogleAccessToken(cfg);
    if (!token) return res.status(400).json({ error: true, message: 'Please connect Google Calendar first.' });

    const [users] = await pool.query('SELECT first_name, email FROM users WHERE status = 1 AND email IS NOT NULL');
    const calId = encodeURIComponent(cfg.calendar_id || 'primary');
    let shared = 0;
    const errors = [];
    for (const u of users) {
      if (!u.email || !u.email.includes('@')) continue;
      if (cfg.connected_email && u.email.toLowerCase() === cfg.connected_email.toLowerCase()) continue;
      const resp = await fetch(`https://www.googleapis.com/calendar/v3/calendars/${calId}/acl?sendNotifications=true`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ role: 'reader', scope: { type: 'user', value: u.email.trim() } })
      });
      if (resp.ok) shared++;
      else {
        const d = await resp.json().catch(() => ({}));
        errors.push(`${u.email}: ${d.error?.message || resp.status}`);
      }
    }
    addCronLog('GCAL', `Shared Google Calendar with ${shared} team member(s)`);
    res.json({
      error: false,
      message: `Shared Google Calendar with ${shared} team member(s)!${errors.length ? ` (${errors.length} skipped)` : ''}`,
      shared,
      errors
    });
  } catch (err) {
    res.status(500).json({ error: true, message: err.message });
  }
});

// Sync All Upcoming Meetings to Google Calendar Now
app.post('/api/google-calendar/sync-upcoming', authMiddleware, async (req, res) => {
  if (!req.user.isStrictAdmin) return res.status(403).json({ error: true, message: 'Admin only.' });
  try {
    const cfg = await getGoogleCalendarSettings();
    const token = await getValidGoogleAccessToken(cfg);
    if (!token) return res.status(400).json({ error: true, message: 'Please connect Google Calendar first.' });
    syncBreaksToGoogle(true);

    const todayStr = getLocalDateStr();
    const calCfg = await getHolidayCalendarConfig();
    const [meetings] = await pool.query(`
      SELECT m.* FROM meetings m WHERE DATE(m.start_date_time) >= ? ORDER BY m.start_date_time ASC LIMIT 50
    `, [todayStr]);
    const govStore = await getMeetingGovernanceStore();
    let syncedRecurring = 0;
    let syncedOneTime = 0;
    let govChanged = false;

    // 1. Sync all Active Recurring Meeting Rules as NATIVE recurring Google Calendar events (RRULE)
    const syncedRuleIds = new Set();
    const syncedRuleTitles = new Set();
    for (const rule of (govStore.recurringRules || [])) {
      if (!rule || !rule.is_active) continue;
      const ruleUserIds = Array.isArray(rule.user_ids) ? rule.user_ids.map(Number).filter(Boolean) : [];
      const [uRows] = ruleUserIds.length
        ? await pool.query('SELECT email FROM users WHERE id IN (?) AND email IS NOT NULL', [ruleUserIds])
        : [[]];
      const guestEmails = (rule.guests || []).map(g => g.email).filter(Boolean);
      // Start at the first upcoming date of the series, including dates already saved as meetings. Off-day shifts are left
      // out for weekly or longer series, because a shifted start would move every later Google date too.
      const startAnchor = getUpcomingSeriesSlots(rule, rule.frequency === 'daily' ? calCfg : null, null)[0]?.date ||
        computeNextRecurringSlotDate(rule, calCfg.pause_recurring_meetings ? calCfg : null) || todayStr;
      const rrule = buildGoogleSeriesRecurrence(rule, govStore.records, calCfg, startAnchor);
      const resSync = await syncMeetingToGoogleCalendar({
        meetingId: `rule_${rule.id}`,
        title: rule.title,
        date: startAnchor,
        startTime: rule.start_time || '10:00',
        endTime: rule.end_time || '11:00',
        description: `Auto-Recurring (${String(rule.frequency || 'weekly').toUpperCase()}) meeting synced from Task Manager`,
        attendeeEmails: [...uRows.map(r => r.email), ...guestEmails],
        existingEventId: rule.google_event_id || null,
        recurrence: rrule
      });
      if (resSync && resSync.eventId) {
        rule.google_event_id = resSync.eventId;
        rule.google_html_link = resSync.htmlLink;
        syncedRuleIds.add(rule.id);
        syncedRuleTitles.add(String(rule.title || '').trim().toLowerCase());
        govChanged = true;
        syncedRecurring++;
      }
    }

    // 2. Clean up old per-occurrence Google Calendar events for synced recurring series, and sync one-time meetings
    let cleanedDuplicates = 0;
    const activeSeriesEventIds = new Set(
      (govStore.recurringRules || []).filter(r => r && r.is_active && r.google_event_id).map(r => r.google_event_id)
    );

    for (const m of meetings) {
      const rec = govStore.records[m.id] || { meeting_id: m.id };
      const titleKey = String(m.title || '').trim().toLowerCase();
      const ownEventId = rec.google_event_id && !activeSeriesEventIds.has(rec.google_event_id) ? rec.google_event_id : null;
      if (rec.status === 'cancelled') {
        if (ownEventId && await deleteGoogleCalendarEvent(ownEventId) === 'removed') {
          govStore.records[m.id] = { ...rec, google_event_id: null, google_html_link: null };
          govChanged = true;
          cleanedDuplicates++;
        }
        continue;
      }
      // Postponed or individually edited dates of a series keep their own event
      if (!isDetachedOccurrence(rec) && ((rec.recurring_rule_id && syncedRuleIds.has(rec.recurring_rule_id)) || syncedRuleTitles.has(titleKey))) {
        // Delete stale individual Google Calendar event if it's not the master recurring series event
        if (rec.google_event_id && !activeSeriesEventIds.has(rec.google_event_id)) {
          await deleteGoogleCalendarEvent(rec.google_event_id);
          govStore.records[m.id] = { ...rec, google_event_id: null, google_html_link: null };
          govChanged = true;
          cleanedDuplicates++;
        }
        continue;
      }
      const [uRows] = await pool.query(
        'SELECT u.email FROM meeting_user mu JOIN users u ON u.id = mu.user_id WHERE mu.meeting_id = ?',
        [m.id]
      );
      const guestEmails = (rec.guests || []).map(g => g.email).filter(Boolean);
      const resSync = await syncMeetingToGoogleCalendar({
        meetingId: m.id,
        title: m.title,
        date: String(m.start_date_time).substring(0, 10),
        startTime: String(m.start_date_time).substring(11, 16),
        endTime: String(m.end_date_time).substring(11, 16),
        description: rec.agenda_notes || '',
        attendeeEmails: [...uRows.map(r => r.email), ...guestEmails],
        existingEventId: ownEventId
      });
      if (resSync && resSync.eventId) {
        govStore.records[m.id] = { ...rec, google_event_id: resSync.eventId, google_html_link: resSync.htmlLink };
        govChanged = true;
        syncedOneTime++;
      }
    }

    // 3. Also scan Google Calendar directly for any orphaned duplicate events matching synced recurring series titles
    const keepEventIds = new Set(activeSeriesEventIds);
    Object.values(govStore.records).forEach(r => { if (r?.google_event_id && isDetachedOccurrence(r)) keepEventIds.add(r.google_event_id); });
    try {
      const calIdEnc = encodeURIComponent(cfg.calendar_id || 'primary');
      const timeMin = encodeURIComponent(`${todayStr}T00:00:00+04:00`);
      const listResp = await fetch(
        `https://www.googleapis.com/calendar/v3/calendars/${calIdEnc}/events?timeMin=${timeMin}&singleEvents=false&maxResults=2500`,
        { headers: { Authorization: `Bearer ${token}` } }
      );
      if (listResp.ok) {
        const listData = await listResp.json();
        const items = Array.isArray(listData.items) ? listData.items : [];
        for (const ev of items) {
          if (!ev || !ev.id || ev.status === 'cancelled') continue;
          const evTitleKey = String(ev.summary || '').trim().toLowerCase();
          if (syncedRuleTitles.has(evTitleKey) && !keepEventIds.has(ev.id) && !activeSeriesEventIds.has(ev.recurringEventId)) {
            await deleteGoogleCalendarEvent(ev.id);
            cleanedDuplicates++;
          }
        }
      }
    } catch { /* ignore cleanup scan error */ }

    if (govChanged) await saveMeetingGovernanceStore(govStore);
    res.json({
      error: false,
      message: `Synced ${syncedRecurring} recurring series & ${syncedOneTime} one-time meeting(s) to Google Calendar${cleanedDuplicates > 0 ? ` (cleaned up ${cleanedDuplicates} old/duplicate event${cleanedDuplicates === 1 ? '' : 's'})` : ''}!`
    });
  } catch (err) {
    res.status(500).json({ error: true, message: err.message });
  }
});

// ==========================================
// MEETING DEFAULTS (OFFICE LOCATION, PHONE & ONLINE LINK)
// Stored in `settings` (variable = 'ceo_meeting_defaults')
// ==========================================
async function getMeetingDefaults() {
  const defaults = {
    default_mode: 'on_location', // 'on_location' | 'online' | 'on_call'
    default_location: '',
    extra_locations: [], // Additional saved rooms / branch locations
    default_office_phone: '',
    extra_phones: [],
    default_online_link: ''
  };
  try {
    const [rows] = await pool.query("SELECT value FROM settings WHERE variable = 'ceo_meeting_defaults' LIMIT 1");
    if (!rows.length || !rows[0].value) return defaults;
    const parsed = JSON.parse(rows[0].value);
    return {
      ...defaults,
      ...parsed,
      default_mode: ['on_location', 'online', 'on_call'].includes(parsed.default_mode) ? parsed.default_mode : 'on_location',
      default_location: String(parsed.default_location || '').trim(),
      extra_locations: Array.isArray(parsed.extra_locations) ? parsed.extra_locations.map(s => String(s || '').trim()).filter(Boolean) : [],
      default_office_phone: String(parsed.default_office_phone || '').trim(),
      extra_phones: Array.isArray(parsed.extra_phones) ? parsed.extra_phones.map(s => String(s || '').trim()).filter(Boolean) : [],
      default_online_link: String(parsed.default_online_link || '').trim()
    };
  } catch {
    return defaults;
  }
}

async function saveMeetingDefaults(input) {
  const current = await getMeetingDefaults();
  const parseList = (val, fallback) => {
    if (Array.isArray(val)) return val.map(s => String(s || '').trim()).filter(Boolean);
    if (typeof val === 'string') return val.split(/\r?\n|,/).map(s => s.trim()).filter(Boolean);
    return fallback;
  };
  const clean = {
    default_mode: ['on_location', 'online', 'on_call'].includes(input.default_mode) ? input.default_mode : current.default_mode,
    default_location: input.default_location !== undefined ? String(input.default_location || '').trim() : current.default_location,
    extra_locations: input.extra_locations !== undefined ? parseList(input.extra_locations, current.extra_locations) : current.extra_locations,
    default_office_phone: input.default_office_phone !== undefined ? String(input.default_office_phone || '').trim() : current.default_office_phone,
    extra_phones: input.extra_phones !== undefined ? parseList(input.extra_phones, current.extra_phones) : current.extra_phones,
    default_online_link: input.default_online_link !== undefined ? String(input.default_online_link || '').trim() : current.default_online_link
  };
  const jsonStr = JSON.stringify(clean);
  const [rows] = await pool.query("SELECT id FROM settings WHERE variable = 'ceo_meeting_defaults' LIMIT 1");
  if (rows.length) {
    await pool.query("UPDATE settings SET value = ?, updated_at = NOW() WHERE variable = 'ceo_meeting_defaults'", [jsonStr]);
  } else {
    await pool.query("INSERT INTO settings (variable, value, created_at, updated_at) VALUES ('ceo_meeting_defaults', ?, NOW(), NOW())", [jsonStr]);
  }
  return clean;
}

app.get('/api/email-branding', authMiddleware, async (req, res) => {
  try {
    const emailBranding = await getEmailBranding();
    res.json({ error: false, emailBranding });
  } catch (err) {
    res.status(500).json({ error: true, message: err.message });
  }
});

app.put('/api/email-branding', authMiddleware, async (req, res) => {
  if (!req.user.isStrictAdmin) {
    return res.status(403).json({ error: true, message: 'Only Super Admin and Admin can configure Email Branding.' });
  }
  try {
    const saved = await saveEmailBranding(req.body || {});
    addCronLog('SETTINGS', `Updated Email Branding (${saved.brand_name} • Header ${saved.header_bg} • Accent ${saved.accent_color})`);
    res.json({ error: false, message: 'Email Branding & Theme saved! All outgoing emails will now use this style.', emailBranding: saved });
  } catch (err) {
    res.status(500).json({ error: true, message: err.message });
  }
});

app.get('/api/meeting-defaults', authMiddleware, async (req, res) => {
  try {
    const meetingDefaults = await getMeetingDefaults();
    res.json({ error: false, meetingDefaults });
  } catch (err) {
    res.status(500).json({ error: true, message: err.message });
  }
});

app.put('/api/meeting-defaults', authMiddleware, async (req, res) => {
  if (!req.user.isStrictAdmin) {
    return res.status(403).json({ error: true, message: 'Only Super Admin and Admin can configure Meeting Defaults.' });
  }
  try {
    const saved = await saveMeetingDefaults(req.body || {});
    addCronLog('SETTINGS', `Saved Meeting Defaults (Mode: ${saved.default_mode} • Location: ${saved.default_location || 'none'} • Phone: ${saved.default_office_phone || 'none'})`);
    res.json({ error: false, message: 'Meeting defaults saved! They will auto-fill when scheduling meetings.', meetingDefaults: saved });
  } catch (err) {
    res.status(500).json({ error: true, message: err.message });
  }
});

// ==========================================
// OPENROUTER AI SETTINGS & MONTHLY MOM COMPILER ENDPOINTS
// ==========================================
app.get('/api/ai-settings/openrouter-free-models', authMiddleware, async (req, res) => {
  if (!req.user.isStrictAdmin) {
    return res.status(403).json({ error: true, message: 'Admin only.' });
  }
  try {
    const forceRefresh = req.query.refresh === '1' || req.query.refresh === 'true';
    const freeModels = await fetchLiveOpenRouterFreeModels(forceRefresh);
    res.json({ error: false, count: freeModels.length, models: freeModels });
  } catch (err) {
    res.status(502).json({ error: true, message: `Could not load live OpenRouter models: ${err.message}` });
  }
});

app.get('/api/ai-settings', authMiddleware, async (req, res) => {
  try {
    const cfg = await getAiSettings();
    // Only return models that the admin actually configured
    const configuredModels = cfg.custom_models || [];
    // Non-admins only receive safe configured model list & enabled flag (never API key)
    if (!req.user.isStrictAdmin) {
      return res.json({
        error: false,
        aiSettings: {
          enabled: cfg.enabled && Boolean(cfg.api_key),
          selected_model: cfg.selected_model,
          models: configuredModels
        }
      });
    }
    res.json({
      error: false,
      aiSettings: {
        enabled: cfg.enabled,
        base_url: cfg.base_url,
        api_key: cfg.api_key ? `••••${cfg.api_key.slice(-6)}` : '',
        has_api_key: Boolean(cfg.api_key),
        selected_model: cfg.selected_model,
        auto_fallback_free: cfg.auto_fallback_free,
        custom_models: configuredModels,
        models: configuredModels
      }
    });
  } catch (err) {
    res.status(500).json({ error: true, message: err.message });
  }
});

app.put('/api/ai-settings', authMiddleware, async (req, res) => {
  if (!req.user.isStrictAdmin) {
    return res.status(403).json({ error: true, message: 'Only Super Admin and Admin can configure AI Settings.' });
  }
  try {
    const saved = await saveAiSettings(req.body || {});
    addCronLog('AI', `Saved OpenRouter AI settings (${saved.enabled ? 'ENABLED' : 'DISABLED'} • Model: ${saved.selected_model})`);
    res.json({ error: false, message: `AI settings saved! Active model: ${saved.selected_model}` });
  } catch (err) {
    res.status(500).json({ error: true, message: err.message });
  }
});

app.post('/api/ai-settings/test', authMiddleware, async (req, res) => {
  if (!req.user.isStrictAdmin) {
    return res.status(403).json({ error: true, message: 'Admin only.' });
  }
  try {
    const modelOverride = req.body?.model || null;
    const baseOrigin = `${req.headers['x-forwarded-proto'] || req.protocol}://${req.get('host')}`;
    const result = await callOpenRouterCompletion({
      modelOverride,
      maxTokens: 60,
      referer: baseOrigin,
      messages: [
        { role: 'user', content: 'Reply with exactly: OpenRouter AI connection verified!' }
      ]
    });
    res.json({
      error: false,
      message: `Connected! Model "${result.modelUsed}" replied: ${result.content.slice(0, 100)}`,
      modelUsed: result.modelUsed
    });
  } catch (err) {
    res.status(400).json({ error: true, message: `OpenRouter Error: ${err.message}` });
  }
});

// Get cached AI Monthly MoM Brief if already compiled for this month
app.get('/api/meetings/monthly-report/ai-brief', authMiddleware, async (req, res) => {
  try {
    const month = req.query.month || getLocalDateStr().substring(0, 7);
    const wsKey = req.query.workspace_id || 'all';
    const cache = await getAiMomCache();
    const key = `${month}__${wsKey}`;
    const aiCfg = await getAiSettings();
    // Only show models configured by Admin in Settings!
    const configuredModels = aiCfg.custom_models || [];
    const compilerModels = configuredModels.length
      ? configuredModels
      : (aiCfg.selected_model ? [normalizeAiModel({ id: aiCfg.selected_model, label: aiCfg.selected_model })].filter(Boolean) : []);
    res.json({
      error: false,
      aiEnabled: Boolean(aiCfg.enabled && aiCfg.api_key),
      selectedModel: aiCfg.selected_model,
      models: compilerModels,
      brief: cache[key] || null
    });
  } catch (err) {
    res.status(500).json({ error: true, message: err.message });
  }
});

// Compile Whole Month Executive Brief from all Meetings MoM + Task Execution Progress via OpenRouter AI
app.post('/api/meetings/monthly-report/ai-compile', authMiddleware, async (req, res) => {
  try {
    const month = (req.body?.month && /^\d{4}-\d{2}$/.test(req.body.month))
      ? req.body.month
      : getLocalDateStr().substring(0, 7);
    const workspaceId = (req.body?.workspace_id && req.body.workspace_id !== 'all') ? Number(req.body.workspace_id) : null;
    const modelOverride = req.body?.model || null;
    const heldWsIds = await getHeldWorkspaceIds();

    let mWhere = 'WHERE DATE_FORMAT(m.start_date_time, "%Y-%m") = ?';
    const mParams = [month];
    if (heldWsIds.length) mWhere += ` AND m.workspace_id NOT IN (${heldWsIds.join(',')})`;
    if (workspaceId) { mWhere += ' AND m.workspace_id = ?'; mParams.push(workspaceId); }

    const [meetings] = await pool.query(`
      SELECT m.id, m.title, m.start_date_time, m.end_date_time, w.title AS workspace_title
      FROM meetings m
      LEFT JOIN workspaces w ON w.id = m.workspace_id
      ${mWhere}
      ORDER BY m.start_date_time ASC
    `, mParams);

    const govStore = await getMeetingGovernanceStore();

    // Also pull the month's task execution summary so AI can compare discussions vs what's actually been done!
    let tWhere = 'WHERE (DATE_FORMAT(t.due_date, "%Y-%m") = ? OR DATE_FORMAT(t.updated_at, "%Y-%m") = ?)';
    const tParams = [month, month];
    if (heldWsIds.length) tWhere += ` AND t.workspace_id NOT IN (${heldWsIds.join(',')})`;
    if (workspaceId) { tWhere += ' AND t.workspace_id = ?'; tParams.push(workspaceId); }

    const [monthTasks] = await pool.query(`
      SELECT t.id, t.title, t.due_date, t.completion_percentage, p.title AS project_title, s.title AS status_title
      FROM tasks t
      LEFT JOIN projects p ON p.id = t.project_id
      LEFT JOIN statuses s ON s.id = t.status_id
      ${tWhere}
      ORDER BY t.updated_at DESC
      LIMIT 80
    `, tParams);

    const meetingSummaries = meetings.map(m => {
      const rec = govStore.records[m.id] || {};
      return {
        date: String(m.start_date_time).substring(0, 10),
        title: m.title,
        workspace: m.workspace_title || 'General',
        status: rec.status || 'scheduled',
        highlights: rec.mom_highlights || '',
        discussion: rec.mom_discussion || '',
        decisions: rec.mom_decisions || '',
        guests: (rec.guests || []).map(g => g.name).join(', ')
      };
    });

    const completedTasks = monthTasks.filter(t => String(t.status_title || '').toLowerCase().includes('complete') || Number(t.completion_percentage) >= 100);
    const pendingTasks = monthTasks.filter(t => !completedTasks.includes(t));

    if (meetings.length === 0 && monthTasks.length === 0) {
      return res.status(400).json({ error: true, message: `No meetings or tasks found for ${month} to compile.` });
    }

    const promptData = `
MONTH: ${month}
TOTAL MEETINGS: ${meetings.length}
MEETINGS & MOM RECORDS:
${meetingSummaries.map((m, i) => `${i + 1}. [${m.date}] ${m.title} (${m.workspace}, ${m.status})
   - Highlights: ${m.highlights || 'None recorded'}
   - Discussion: ${m.discussion || 'None recorded'}
   - Decisions/Actions: ${m.decisions || 'None recorded'}`).join('\n')}

COMPLETED TASKS THIS MONTH (${completedTasks.length}):
${completedTasks.slice(0, 30).map(t => `- ${t.title} [${t.project_title || 'General'}] (100%)`).join('\n') || 'None'}

IN-PROGRESS / PENDING TASKS THIS MONTH (${pendingTasks.length}):
${pendingTasks.slice(0, 30).map(t => `- ${t.title} [${t.project_title || 'General'}] (${t.status_title || 'Open'}, ${t.completion_percentage || 0}%, Due: ${t.due_date ? String(t.due_date).substring(0, 10) : 'No date'})`).join('\n') || 'None'}
`.trim();

    const systemPrompt = `You are an Executive Chief-of-Staff AI compiling a crisp, high-clarity Monthly Management Brief for a CEO.
Analyze ALL meeting discussions (MoM), highlights, decisions, AND actual task execution progress.
Return STRICT valid JSON only (no markdown code fences) with this exact schema:
{
  "track_score": 0-100,
  "track_status": "On Track" | "Needs Attention" | "At Risk",
  "executive_summary": "3-4 crisp sentences summarizing the entire month's progress, alignment, and direction.",
  "key_discussions": ["Clear bullet point summarizing a major discussion theme from the meetings", "..."],
  "accomplishments_done": ["Clear bullet point of what was actually executed/completed on those discussions", "..."],
  "pending_and_gaps": ["Clear bullet point of open decisions, unrecorded MoMs, blockers, or pending items", "..."],
  "improvements_and_roadmap": ["Concrete, actionable improvement to implement next month to keep the team on track", "..."]
}`;

    const baseOrigin = `${req.headers['x-forwarded-proto'] || req.protocol}://${req.get('host')}`;
    const aiRes = await callOpenRouterCompletion({
      modelOverride,
      maxTokens: 1800,
      referer: baseOrigin,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: promptData }
      ]
    });

    // Parse JSON cleanly even if the model wraps it in ```json ... ```
    let parsed = null;
    try {
      const cleaned = aiRes.content.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
      const firstBrace = cleaned.indexOf('{');
      const lastBrace = cleaned.lastIndexOf('}');
      parsed = JSON.parse(firstBrace >= 0 && lastBrace > firstBrace ? cleaned.slice(firstBrace, lastBrace + 1) : cleaned);
    } catch {
      parsed = {
        track_score: 75,
        track_status: 'Needs Attention',
        executive_summary: aiRes.content,
        key_discussions: [],
        accomplishments_done: [],
        pending_and_gaps: [],
        improvements_and_roadmap: []
      };
    }

    const compiledBrief = {
      month,
      workspace_id: workspaceId || 'all',
      model_used: aiRes.modelUsed,
      compiled_at: getLocalDateTimeStr(),
      compiled_by: `${req.user.first_name} ${req.user.last_name || ''}`.trim(),
      meetings_analyzed: meetings.length,
      tasks_analyzed: monthTasks.length,
      track_score: Math.max(0, Math.min(100, Number(parsed.track_score) || 75)),
      track_status: parsed.track_status || 'On Track',
      executive_summary: String(parsed.executive_summary || ''),
      key_discussions: Array.isArray(parsed.key_discussions) ? parsed.key_discussions : [],
      accomplishments_done: Array.isArray(parsed.accomplishments_done) ? parsed.accomplishments_done : [],
      pending_and_gaps: Array.isArray(parsed.pending_and_gaps) ? parsed.pending_and_gaps : [],
      improvements_and_roadmap: Array.isArray(parsed.improvements_and_roadmap) ? parsed.improvements_and_roadmap : []
    };

    const cache = await getAiMomCache();
    cache[`${month}__${workspaceId || 'all'}`] = compiledBrief;
    await saveAiMomCache(cache);
    addCronLog('AI_MOM', `Compiled AI Monthly Brief for ${month} using ${aiRes.modelUsed}`);

    res.json({ error: false, message: `AI Monthly Brief compiled via ${aiRes.modelUsed}!`, brief: compiledBrief });
  } catch (err) {
    res.status(500).json({ error: true, message: err.message });
  }
});

// Interactive Multi-Turn AI Q&A Conversation about the Whole Month's Meetings, MoMs, Attendance & Tasks
app.post('/api/meetings/monthly-report/ai-chat', authMiddleware, async (req, res) => {
  try {
    const month = (req.body?.month && /^\d{4}-\d{2}$/.test(req.body.month))
      ? req.body.month
      : getLocalDateStr().substring(0, 7);
    const workspaceId = (req.body?.workspace_id && req.body.workspace_id !== 'all') ? Number(req.body.workspace_id) : null;
    const modelOverride = req.body?.model || null;
    const question = String(req.body?.question || '').trim();
    if (!question) {
      return res.status(400).json({ error: true, message: 'Please enter a question to ask the AI.' });
    }

    const rawHistory = Array.isArray(req.body?.history) ? req.body.history : [];
    const safeHistory = rawHistory
      .filter(h => h && (h.role === 'user' || h.role === 'assistant') && String(h.content || '').trim())
      .slice(-10)
      .map(h => ({ role: h.role, content: String(h.content).trim().slice(0, 2000) }));

    const heldWsIds = await getHeldWorkspaceIds();
    let mWhere = 'WHERE DATE_FORMAT(m.start_date_time, "%Y-%m") = ?';
    const mParams = [month];
    if (heldWsIds.length) mWhere += ` AND m.workspace_id NOT IN (${heldWsIds.join(',')})`;
    if (workspaceId) { mWhere += ' AND m.workspace_id = ?'; mParams.push(workspaceId); }

    const [meetings] = await pool.query(`
      SELECT m.id, m.title, m.start_date_time, m.end_date_time, w.title AS workspace_title
      FROM meetings m
      LEFT JOIN workspaces w ON w.id = m.workspace_id
      ${mWhere}
      ORDER BY m.start_date_time ASC
    `, mParams);

    const meetingIds = meetings.map(m => m.id);
    const attendeesByMeeting = {};
    if (meetingIds.length) {
      const [mUsers] = await pool.query(`
        SELECT mu.meeting_id, mu.user_id, CONCAT(u.first_name, ' ', COALESCE(u.last_name, '')) AS full_name
        FROM meeting_user mu
        JOIN users u ON u.id = mu.user_id
        WHERE mu.meeting_id IN (${meetingIds.map(() => '?').join(',')})
      `, meetingIds);
      mUsers.forEach(r => {
        if (!attendeesByMeeting[r.meeting_id]) attendeesByMeeting[r.meeting_id] = [];
        attendeesByMeeting[r.meeting_id].push({ id: r.user_id, name: String(r.full_name || '').trim() });
      });
    }

    const govStore = await getMeetingGovernanceStore();

    let tWhere = 'WHERE (DATE_FORMAT(t.due_date, "%Y-%m") = ? OR DATE_FORMAT(t.updated_at, "%Y-%m") = ?)';
    const tParams = [month, month];
    if (heldWsIds.length) tWhere += ` AND t.workspace_id NOT IN (${heldWsIds.join(',')})`;
    if (workspaceId) { tWhere += ' AND t.workspace_id = ?'; tParams.push(workspaceId); }

    const [monthTasks] = await pool.query(`
      SELECT t.id, t.title, t.due_date, t.completion_percentage, p.title AS project_title, s.title AS status_title
      FROM tasks t
      LEFT JOIN projects p ON p.id = t.project_id
      LEFT JOIN statuses s ON s.id = t.status_id
      ${tWhere}
      ORDER BY t.updated_at DESC
      LIMIT 80
    `, tParams);

    const completedTasks = monthTasks.filter(t => String(t.status_title || '').toLowerCase().includes('complete') || Number(t.completion_percentage) >= 100);
    const pendingTasks = monthTasks.filter(t => !completedTasks.includes(t));

    const meetingLines = meetings.map((m, i) => {
      const rec = govStore.records[m.id] || {};
      const attMap = rec.attendance || {};
      const attendees = (attendeesByMeeting[m.id] || []).map(u => `${u.name} (${attMap[u.id] || 'invited'})`);
      const guests = (rec.guests || []).map(g => `${g.name} [Guest: ${g.status || 'invited'}]`);
      const people = [...attendees, ...guests].join(', ') || 'None listed';
      return `${i + 1}. [${String(m.start_date_time).substring(0, 10)}] ${m.title} (${m.workspace_title || 'General'}, ${rec.status || 'scheduled'})
   - Participants & Attendance: ${people}
   - Highlights: ${rec.mom_highlights || 'None recorded'}
   - Discussion: ${rec.mom_discussion || 'None recorded'}
   - Decisions/Actions: ${rec.mom_decisions || 'None recorded'}`;
    }).join('\n');

    const contextBlock = `
MONTH: ${month}
TOTAL MEETINGS: ${meetings.length}
MEETINGS, ATTENDANCE & MOM RECORDS:
${meetingLines || 'No meetings recorded for this month.'}

COMPLETED TASKS THIS MONTH (${completedTasks.length}):
${completedTasks.slice(0, 30).map(t => `- ${t.title} [${t.project_title || 'General'}] (100%)`).join('\n') || 'None'}

IN-PROGRESS / PENDING TASKS THIS MONTH (${pendingTasks.length}):
${pendingTasks.slice(0, 30).map(t => `- ${t.title} [${t.project_title || 'General'}] (${t.status_title || 'Open'}, ${t.completion_percentage || 0}%, Due: ${t.due_date ? String(t.due_date).substring(0, 10) : 'No date'})`).join('\n') || 'None'}
`.trim();

    const systemPrompt = `You are an Executive Chief-of-Staff AI Assistant answering a CEO/Manager's questions about the entire month (${month}) of meetings, Minutes of Meeting (MoM), attendance, and task execution.

Rules:
- Base your answers strictly on the provided Month Context below.
- Cite exact meeting dates, meeting titles, participant names, or task names whenever relevant.
- If a topic was NOT discussed or recorded in the month's data, say so clearly and honestly instead of inventing details.
- Keep responses crisp, structured (short bullet points), and actionable for management.

=== MONTH DATA CONTEXT ===
${contextBlock}
=== END MONTH DATA CONTEXT ===`;

    const baseOrigin = `${req.headers['x-forwarded-proto'] || req.protocol}://${req.get('host')}`;
    const aiRes = await callOpenRouterCompletion({
      modelOverride,
      maxTokens: 1200,
      referer: baseOrigin,
      messages: [
        { role: 'system', content: systemPrompt },
        ...safeHistory,
        { role: 'user', content: question }
      ]
    });

    res.json({
      error: false,
      reply: aiRes.content,
      modelUsed: aiRes.modelUsed,
      meetingsAnalyzed: meetings.length,
      tasksAnalyzed: monthTasks.length
    });
  } catch (err) {
    res.status(500).json({ error: true, message: err.message });
  }
});

// ==========================================
// DAILY MANDATORY CHECKLISTS & MONTHLY/YEARLY KPI SCORECARD
// Stored cleanly in `settings` (variable = 'ceo_daily_checklists_store')
// ==========================================
async function getDailyChecklistStore() {
  const defaults = { templates: [], logs: {}, last_auto_remind_date: '' };
  try {
    const [rows] = await pool.query("SELECT value FROM settings WHERE variable = 'ceo_daily_checklists_store' LIMIT 1");
    if (!rows.length || !rows[0].value) return defaults;
    const parsed = JSON.parse(rows[0].value);
    return {
      templates: Array.isArray(parsed.templates) ? parsed.templates : [],
      logs: (parsed.logs && typeof parsed.logs === 'object') ? parsed.logs : {},
      last_auto_remind_date: String(parsed.last_auto_remind_date || '')
    };
  } catch {
    return defaults;
  }
}

async function saveDailyChecklistStore(store) {
  // Keep up to 400 days of daily logs (more than a full year for Yearly KPI!)
  const logDates = Object.keys(store.logs || {}).sort();
  if (logDates.length > 400) {
    logDates.slice(0, logDates.length - 400).forEach(d => delete store.logs[d]);
  }
  const jsonStr = JSON.stringify({
    templates: Array.isArray(store.templates) ? store.templates : [],
    logs: store.logs || {},
    last_auto_remind_date: String(store.last_auto_remind_date || '')
  });
  const [rows] = await pool.query("SELECT id FROM settings WHERE variable = 'ceo_daily_checklists_store' LIMIT 1");
  if (rows.length) {
    await pool.query("UPDATE settings SET value = ?, updated_at = NOW() WHERE variable = 'ceo_daily_checklists_store'", [jsonStr]);
  } else {
    await pool.query("INSERT INTO settings (variable, value, created_at, updated_at) VALUES ('ceo_daily_checklists_store', ?, NOW(), NOW())", [jsonStr]);
  }
}

// ---- Checklist schedules ----
// frequency: daily | weekly (weekdays) | monthly | quarterly | yearly (counted from start_date)
// target_time is the start time and end_time the deadline; an item without end_time is late after target_time.
// Weekly and longer items that fall on an off-day or holiday move to the next working day.
const CHECKLIST_MONTH_STEPS = { monthly: 1, quarterly: 3, yearly: 12 };

// The schedule in force on a date, so that editing an item doesn't change the KPI of earlier days
function getChecklistSchedule(tpl, dateStr) {
  const past = (tpl.past_schedules || []).find(p => dateStr < p.until);
  const src = past || tpl;
  return { frequency: src.frequency || 'daily', weekdays: src.weekdays || [], start_date: src.start_date || '' };
}

function isChecklistDue(tpl, dateStr, calCfg) {
  const createdDate = String(tpl.created_at || '').substring(0, 10);
  const fallsOn = (d) => {
    const sch = getChecklistSchedule(tpl, d);
    if (sch.frequency === 'daily' || d < createdDate) return false;
    if (sch.frequency === 'weekly') return sch.weekdays.includes(new Date(d + 'T12:00:00Z').getUTCDay());
    if (!sch.start_date || d < sch.start_date) return false;
    const [ay, am, ad] = sch.start_date.split('-').map(Number);
    const [y, m, day] = d.split('-').map(Number);
    const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
    return ((y - ay) * 12 + (m - am)) % CHECKLIST_MONTH_STEPS[sch.frequency] === 0 && day === Math.min(ad, lastDay);
  };
  if (getChecklistSchedule(tpl, dateStr).frequency === 'daily') return true;
  if (getOffDayInfo(dateStr, calCfg).isOff) return false;
  if (fallsOn(dateStr)) return true;
  for (let i = 1; i <= 31; i++) {
    const prev = addDaysToDateStr(dateStr, -i);
    if (!getOffDayInfo(prev, calCfg).isOff) return false;
    if (fallsOn(prev)) return true;
  }
  return false;
}

function getNextChecklistDue(tpl, afterDateStr, calCfg) {
  for (let i = 1; i <= 400; i++) {
    const d = addDaysToDateStr(afterDateStr, i);
    if (isChecklistDue(tpl, d, calCfg)) return d;
  }
  return '';
}

// What one person has to do on a date. On today's list, a missed weekly/monthly item stays until it is done.
function getChecklistEntries(templates, store, dateStr, calCfg) {
  const isToday = dateStr === getLocalDateStr();
  const entries = [];
  templates.forEach(tpl => {
    const logOn = d => store.logs?.[d]?.[Number(tpl.user_id)]?.[tpl.id] || {};
    if (isChecklistDue(tpl, dateStr, calCfg)) {
      entries.push({ tpl, due_date: dateStr, overdue: false, log: logOn(dateStr) });
      return;
    }
    if (!isToday) return;
    const createdDate = String(tpl.created_at || '').substring(0, 10);
    for (let i = 1; i <= 400; i++) {
      const d = addDaysToDateStr(dateStr, -i);
      if (d < createdDate || getChecklistSchedule(tpl, d).frequency === 'daily') return;
      if (!isChecklistDue(tpl, d, calCfg)) continue;
      const log = logOn(d);
      if (!log.checked || String(log.checked_at_iso || '').startsWith(dateStr)) {
        entries.push({ tpl, due_date: d, overdue: true, log });
      }
      return;
    }
  });
  return entries;
}

function formatChecklistTime(tpl) {
  if (!tpl.target_time) return '';
  return tpl.end_time ? `${formatTime12h(tpl.target_time)} – ${formatTime12h(tpl.end_time)}` : formatTime12h(tpl.target_time);
}

function describePendingChecklist(pending) {
  return pending.map(p => {
    const extra = [formatChecklistTime(p.tpl), p.overdue ? `overdue since ${p.due_date}` : ''].filter(Boolean).join(', ');
    return `• ${p.tpl.title}${extra ? ` (${extra})` : ''}`;
  }).join('<br>');
}

// The creator and admins can edit or delete an item. A person can't remove work that someone else assigned to them.
function canManageChecklistItem(user, tpl) {
  if (user.isStrictAdmin || Number(tpl.created_by) === Number(user.id)) return true;
  return Boolean(user.isAdminOrHasAllDataAccess) && Number(tpl.user_id) !== Number(user.id);
}

// Returns { value } or { error }
function parseChecklistItemInput(body) {
  const title = String(body?.title || '').trim();
  if (!title) return { error: 'Checklist item title is required.' };
  const time = v => String(v || '').trim().substring(0, 5);
  const isTime = v => /^([01]\d|2[0-3]):[0-5]\d$/.test(v);
  const target_time = time(body.target_time);
  const end_time = time(body.end_time);
  if ((target_time && !isTime(target_time)) || (end_time && !isTime(end_time))) return { error: 'Please enter a valid time.' };
  if (end_time && !target_time) return { error: 'Please enter a start time too.' };
  if (end_time && end_time <= target_time) return { error: 'End time must be after start time.' };

  const frequency = body.frequency || 'daily';
  const value = { title, target_time, end_time, is_mandatory: body.is_mandatory !== false, frequency, weekdays: [], start_date: '' };
  if (frequency === 'weekly') {
    value.weekdays = normalizeWeekdays(body.weekdays);
    if (!value.weekdays.length) return { error: 'Choose at least one day of the week.' };
  } else if (CHECKLIST_MONTH_STEPS[frequency]) {
    const d = String(body.start_date || '');
    const dt = /^\d{4}-\d{2}-\d{2}$/.test(d) ? new Date(d + 'T12:00:00Z') : null;
    if (!dt || isNaN(dt) || dt.toISOString().substring(0, 10) !== d) return { error: 'Choose the first due date.' };
    value.start_date = d;
  } else if (frequency !== 'daily') {
    return { error: 'Unknown repeat option.' };
  }
  return { value };
}

// GET /api/checklists?date=YYYY-MM-DD&user_id=all|<id>
app.get('/api/checklists', authMiddleware, async (req, res) => {
  try {
    const todayStr = getLocalDateStr();
    const dateStr = (req.query.date && /^\d{4}-\d{2}-\d{2}$/.test(req.query.date)) ? req.query.date : todayStr;
    const isAdminView = Boolean(req.user.isAdminOrHasAllDataAccess || req.user.isStrictAdmin);
    const requestedUid = (isAdminView && req.query.user_id && req.query.user_id !== 'all')
      ? Number(req.query.user_id)
      : Number(req.user.id);

    const store = await getDailyChecklistStore();
    const calCfg = await getHolidayCalendarConfig();
    const offInfo = getOffDayInfo(dateStr, calCfg);

    const [usersRows] = await pool.query(`
      SELECT u.id, u.first_name, u.last_name, u.email,
             GROUP_CONCAT(DISTINCT r.name SEPARATOR ', ') AS role_names
      FROM users u
      LEFT JOIN model_has_roles mhr ON mhr.model_id = u.id AND mhr.model_type LIKE '%User'
      LEFT JOIN roles r ON r.id = mhr.role_id
      WHERE u.status = 1
      GROUP BY u.id
      ORDER BY u.first_name ASC
    `);
    const userMap = new Map();
    usersRows.forEach(u => userMap.set(Number(u.id), {
      id: Number(u.id),
      name: `${u.first_name || ''} ${u.last_name || ''}`.trim(),
      email: u.email || '',
      role: u.role_names || 'Team Member'
    }));

    const activeTemplates = (store.templates || []).filter(t => t && t.is_active !== false);

    // Build focused checklist for requestedUid (Employee's own checklist or selected user for Admin)
    const targetTemplates = activeTemplates.filter(t => Number(t.user_id) === requestedUid);
    const targetEntries = getChecklistEntries(targetTemplates, store, dateStr, calCfg);

    const creatorIds = [...new Set(targetTemplates.map(t => Number(t.created_by)).filter(Boolean))];
    const [creatorRows] = creatorIds.length
      ? await pool.query('SELECT id, first_name, last_name FROM users WHERE id IN (?)', [creatorIds])
      : [[]];
    const creatorNames = new Map(creatorRows.map(u => [Number(u.id), `${u.first_name || ''} ${u.last_name || ''}`.trim()]));
    const describeItem = t => ({
      id: t.id,
      user_id: Number(t.user_id),
      title: t.title,
      target_time: t.target_time || '',
      end_time: t.end_time || '',
      frequency: t.frequency || 'daily',
      weekdays: t.weekdays || [],
      start_date: t.start_date || '',
      is_mandatory: t.is_mandatory !== false,
      created_by: Number(t.created_by) || null,
      created_by_name: creatorNames.get(Number(t.created_by)) || '',
      can_manage: canManageChecklistItem(req.user, t)
    });
    const myItems = targetEntries.map(({ tpl, due_date, overdue, log }) => ({
      ...describeItem(tpl),
      due_date,
      overdue,
      checked: Boolean(log.checked),
      checked_at: log.checked_at || '',
      is_late: Boolean(log.is_late),
      comment: log.comment || ''
    })).sort((a, b) => (b.overdue - a.overdue) || (a.target_time || '99').localeCompare(b.target_time || '99'));

    // Weekly, monthly... items that aren't due on this date
    const shownIds = new Set(myItems.map(it => it.id));
    const laterItems = targetTemplates.filter(t => !shownIds.has(t.id))
      .map(t => ({ ...describeItem(t), next_due: getNextChecklistDue(t, dateStr, calCfg) }))
      .sort((a, b) => (a.next_due || '9').localeCompare(b.next_due || '9'));

    // Build compact Team Compliance Board (Admin/Manager only)
    const teamBoard = [];
    if (isAdminView) {
      const grouped = new Map();
      activeTemplates.forEach(t => {
        const uid = Number(t.user_id);
        if (!grouped.has(uid)) grouped.set(uid, []);
        grouped.get(uid).push(t);
      });
      for (const [uid, userTemplates] of grouped.entries()) {
        const uInfo = userMap.get(uid) || { id: uid, name: `User #${uid}`, role: 'Team Member' };
        const items = getChecklistEntries(userTemplates, store, dateStr, calCfg);
        let done = 0;
        let lastCheck = '';
        let latestComment = '';
        items.forEach(it => {
          const entry = it.log;
          if (entry.checked) {
            done++;
            if (entry.checked_at && (!lastCheck || entry.checked_at > lastCheck)) {
              lastCheck = entry.checked_at;
              if (entry.comment) latestComment = entry.comment;
            } else if (!latestComment && entry.comment) {
              latestComment = entry.comment;
            }
          }
        });
        teamBoard.push({
          user_id: uid,
          name: uInfo.name,
          role: uInfo.role,
          done,
          total: items.length,
          pct: items.length ? Math.round((done / items.length) * 100) : 0,
          last_check: lastCheck,
          latest_comment: latestComment,
          pending: items.filter(it => !it.log.checked).map(it => ({
            title: it.tpl.title,
            target_time: it.tpl.target_time || '',
            end_time: it.tpl.end_time || '',
            overdue: it.overdue
          }))
        });
      }
      teamBoard.sort((a, b) => a.pct - b.pct || a.name.localeCompare(b.name));
    }

    res.json({
      error: false,
      date: dateStr,
      isToday: dateStr === todayStr,
      offDay: offInfo,
      isAdminView,
      selectedUser: userMap.get(requestedUid) || { id: requestedUid, name: 'Team Member', role: '' },
      items: myItems,
      laterItems,
      teamBoard
    });
  } catch (err) {
    res.status(500).json({ error: true, message: err.message });
  }
});

// Add a new mandatory checklist item for a user (Admin / Manager)
app.post('/api/checklists/items', authMiddleware, async (req, res) => {
  if (!req.user.isAdminOrHasAllDataAccess && !req.user.isStrictAdmin) {
    return res.status(403).json({ error: true, message: 'Only Admins / Managers can assign daily checklist items.' });
  }
  try {
    const userId = Number(req.body?.user_id);
    if (!userId) return res.status(400).json({ error: true, message: 'Choose an employee.' });
    const parsed = parseChecklistItemInput(req.body);
    if (parsed.error) return res.status(400).json({ error: true, message: parsed.error });

    const store = await getDailyChecklistStore();
    const newItem = {
      id: `cl_${Date.now()}_${Math.floor(Math.random() * 1000)}`,
      user_id: userId,
      ...parsed.value,
      is_active: true,
      created_by: req.user.id,
      created_at: getLocalDateTimeStr()
    };
    store.templates.push(newItem);
    await saveDailyChecklistStore(store);
    const calCfg = await getHolidayCalendarConfig();
    const todayStr = getLocalDateStr();
    const nextDue = isChecklistDue(newItem, todayStr, calCfg) ? todayStr : getNextChecklistDue(newItem, todayStr, calCfg);
    res.json({
      error: false,
      message: `Added "${newItem.title}"${nextDue && nextDue !== todayStr ? ` — first due ${nextDue}` : ''}`,
      item: newItem
    });
  } catch (err) {
    res.status(500).json({ error: true, message: err.message });
  }
});

// Edit a checklist item (its creator or an admin)
app.put('/api/checklists/items/:itemId', authMiddleware, async (req, res) => {
  try {
    const parsed = parseChecklistItemInput(req.body);
    if (parsed.error) return res.status(400).json({ error: true, message: parsed.error });

    const store = await getDailyChecklistStore();
    const tpl = store.templates.find(t => t.id === req.params.itemId);
    if (!tpl) return res.status(404).json({ error: true, message: 'Checklist item not found.' });
    if (!canManageChecklistItem(req.user, tpl)) {
      return res.status(403).json({ error: true, message: 'Only the person who added this item or an admin can edit it.' });
    }

    // Keep the old schedule for earlier days when the repeat option changes
    const todayStr = getLocalDateStr();
    const before = getChecklistSchedule(tpl, todayStr);
    const { frequency, weekdays, start_date } = parsed.value;
    if (JSON.stringify(before) !== JSON.stringify({ frequency, weekdays, start_date })) {
      const past = (tpl.past_schedules || []).filter(p => p.until < todayStr);
      if ((tpl.past_schedules || []).some(p => p.until === todayStr)) {
        past.push(tpl.past_schedules.find(p => p.until === todayStr));
      } else if (String(tpl.created_at || '').substring(0, 10) < todayStr) {
        past.push({ ...before, until: todayStr });
      }
      tpl.past_schedules = past;
    }
    Object.assign(tpl, parsed.value, { updated_by: req.user.id, updated_at: getLocalDateTimeStr() });
    await saveDailyChecklistStore(store);
    res.json({ error: false, message: 'Checklist item updated' });
  } catch (err) {
    res.status(500).json({ error: true, message: err.message });
  }
});

// Remove a checklist item (its creator or an admin)
app.delete('/api/checklists/items/:itemId', authMiddleware, async (req, res) => {
  try {
    const { itemId } = req.params;
    const store = await getDailyChecklistStore();
    const tpl = store.templates.find(t => t.id === itemId);
    if (!tpl) return res.status(404).json({ error: true, message: 'Checklist item not found.' });
    if (!canManageChecklistItem(req.user, tpl)) {
      return res.status(403).json({ error: true, message: 'Only the person who added this item or an admin can delete it.' });
    }
    store.templates = store.templates.filter(t => t.id !== itemId);
    await saveDailyChecklistStore(store);
    res.json({ error: false, message: 'Checklist item removed' });
  } catch (err) {
    res.status(500).json({ error: true, message: err.message });
  }
});

// Check / Uncheck or update remark on a daily checklist item (auto-stamps UAE GMT+4 time)
app.post('/api/checklists/check', authMiddleware, async (req, res) => {
  try {
    const { item_id, date, checked, comment = '' } = req.body || {};
    const dateStr = (date && /^\d{4}-\d{2}-\d{2}$/.test(date)) ? date : getLocalDateStr();
    const store = await getDailyChecklistStore();
    const tpl = (store.templates || []).find(t => t.id === item_id);
    if (!tpl) {
      return res.status(404).json({ error: true, message: 'Checklist item not found.' });
    }
    const ownerUid = Number(tpl.user_id);
    const isAdmin = Boolean(req.user.isAdminOrHasAllDataAccess || req.user.isStrictAdmin);
    if (!isAdmin && Number(req.user.id) !== ownerUid) {
      return res.status(403).json({ error: true, message: 'You can only update your own daily checklist.' });
    }

    if (!isChecklistDue(tpl, dateStr, await getHolidayCalendarConfig())) {
      return res.status(400).json({ error: true, message: 'This item is not due on that date. Please refresh.' });
    }

    if (!store.logs[dateStr]) store.logs[dateStr] = {};
    if (!store.logs[dateStr][ownerUid]) store.logs[dateStr][ownerUid] = {};
    const prev = store.logs[dateStr][ownerUid][item_id] || {};

    const nowUaeFull = getLocalDateTimeStr();
    const nowUaeHHMM = nowUaeFull.substring(11, 16);
    const nextChecked = checked !== undefined ? Boolean(checked) : Boolean(prev.checked);
    const stampedTime = nextChecked ? (prev.checked && prev.checked_at ? prev.checked_at : nowUaeHHMM) : '';
    const deadline = tpl.end_time || tpl.target_time;
    const doneAfterDueDay = getChecklistSchedule(tpl, dateStr).frequency !== 'daily' && dateStr < nowUaeFull.substring(0, 10);
    const isLate = prev.checked && nextChecked
      ? Boolean(prev.is_late)
      : Boolean(nextChecked && (doneAfterDueDay || (deadline && stampedTime > deadline)));

    store.logs[dateStr][ownerUid][item_id] = {
      checked: nextChecked,
      checked_at: stampedTime,
      checked_at_iso: nextChecked ? (prev.checked_at_iso || nowUaeFull) : '',
      is_late: isLate,
      comment: String(comment !== undefined ? comment : (prev.comment || '')).trim().slice(0, 500),
      updated_by: req.user.id
    };
    await saveDailyChecklistStore(store);

    res.json({
      error: false,
      message: nextChecked ? `Checked off at ${formatTime12h(stampedTime)} (GMT+4)` : 'Marked as pending',
      entry: store.logs[dateStr][ownerUid][item_id]
    });
  } catch (err) {
    res.status(500).json({ error: true, message: err.message });
  }
});

// Nudge / Remind one or all employees with pending checklist items
app.post('/api/checklists/remind', authMiddleware, async (req, res) => {
  if (!req.user.isAdminOrHasAllDataAccess && !req.user.isStrictAdmin) {
    return res.status(403).json({ error: true, message: 'Admin / Manager only.' });
  }
  try {
    const dateStr = (req.body?.date && /^\d{4}-\d{2}-\d{2}$/.test(req.body.date)) ? req.body.date : getLocalDateStr();
    const targetUserId = req.body?.user_id ? Number(req.body.user_id) : null;
    const store = await getDailyChecklistStore();
    const activeTemplates = (store.templates || []).filter(t => t && t.is_active !== false);
    const calCfg = await getHolidayCalendarConfig();

    const byUser = new Map();
    activeTemplates.forEach(t => {
      const uid = Number(t.user_id);
      if (targetUserId && uid !== targetUserId) return;
      if (!byUser.has(uid)) byUser.set(uid, []);
      byUser.get(uid).push(t);
    });

    const brand = await getEmailBranding();
    let reminded = 0;
    for (const [uid, userTemplates] of byUser.entries()) {
      const items = getChecklistEntries(userTemplates, store, dateStr, calCfg);
      const pending = items.filter(it => !it.log.checked);
      if (pending.length === 0) continue;

      const detailCard = buildExecutiveDetailTable([
        { label: 'Date', value: dateStr, bold: true },
        { label: 'Pending Items', value: `${pending.length} of ${items.length} remaining`, bold: true },
        { label: 'Unchecked Tasks', value: describePendingChecklist(pending) }
      ], { accentColor: brand.accent_color, headerBg: brand.header_bg });

      await notifyUsersAndSendEmail({
        workspace_id: 5,
        from_user_id: req.user.id,
        type: 'task',
        type_id: 0,
        action: 'reminder',
        title: `✅ Checklist Reminder: ${pending.length} item(s) pending`,
        message: `${req.user.first_name} reminded you to complete ${pending.length} pending checklist item(s) for ${dateStr}: ${pending.map(p => p.tpl.title).join(', ')}.`,
        emailSubject: `[Action Required] ${pending.length} Checklist Item(s) Pending — ${dateStr}`,
        emailHtml: `
          <p style="margin:0 0 8px 0;color:#4a443a;"><strong>${req.user.first_name} ${req.user.last_name || ''}</strong> sent a reminder regarding your pending mandatory checklist items:</p>
          ${detailCard}
        `,
        user_ids: [uid],
        send_email: true
      });
      reminded++;
    }

    res.json({
      error: false,
      message: reminded > 0 ? `Sent Email + WhatsApp reminder to ${reminded} employee(s)!` : 'Everyone is already 100% done for this date!'
    });
  } catch (err) {
    res.status(500).json({ error: true, message: err.message });
  }
});

// Monthly & Yearly Daily Checklist KPI Scorecard
app.get('/api/checklists/kpi', authMiddleware, async (req, res) => {
  try {
    const period = req.query.period === 'yearly' ? 'yearly' : 'monthly';
    const todayStr = getLocalDateStr();
    const month = (req.query.month && /^\d{4}-\d{2}$/.test(req.query.month)) ? req.query.month : todayStr.substring(0, 7);
    const year = (req.query.year && /^\d{4}$/.test(req.query.year)) ? req.query.year : todayStr.substring(0, 4);

    let startDate, endDate;
    if (period === 'yearly') {
      startDate = `${year}-01-01`;
      endDate = `${year}-12-31`;
    } else {
      const [y, m] = month.split('-').map(Number);
      const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
      startDate = `${month}-01`;
      endDate = `${month}-${String(lastDay).padStart(2, '0')}`;
    }
    // Cap endDate at todayStr so future days aren't counted as missed!
    const effectiveEnd = endDate > todayStr ? todayStr : endDate;

    const store = await getDailyChecklistStore();
    const calCfg = await getHolidayCalendarConfig();
    const isAdmin = Boolean(req.user.isAdminOrHasAllDataAccess || req.user.isStrictAdmin);

    const [usersRows] = await pool.query(`
      SELECT u.id, u.first_name, u.last_name,
             GROUP_CONCAT(DISTINCT r.name SEPARATOR ', ') AS role_names
      FROM users u
      LEFT JOIN model_has_roles mhr ON mhr.model_id = u.id AND mhr.model_type LIKE '%User'
      LEFT JOIN roles r ON r.id = mhr.role_id
      WHERE u.status = 1
      GROUP BY u.id
    `);
    const userMap = new Map();
    usersRows.forEach(u => userMap.set(Number(u.id), {
      name: `${u.first_name || ''} ${u.last_name || ''}`.trim(),
      role: u.role_names || 'Team Member'
    }));

    // Pull approved leaves in range so leave days never penalize KPI!
    const [leaveRows] = await pool.query(`
      SELECT user_id, DATE(from_date) AS f, DATE(to_date) AS t
      FROM leave_requests
      WHERE LOWER(COALESCE(status, '')) = 'approved'
        AND DATE(from_date) <= ? AND DATE(to_date) >= ?
    `, [effectiveEnd, startDate]).catch(() => [[]]);

    const leavesByUser = new Map();
    (leaveRows || []).forEach(lv => {
      const uid = Number(lv.user_id);
      if (!leavesByUser.has(uid)) leavesByUser.set(uid, []);
      leavesByUser.get(uid).push({
        from: String(lv.f).substring(0, 10),
        to: String(lv.t).substring(0, 10)
      });
    });

    // Build list of working dates from startDate to effectiveEnd
    const workingDates = [];
    if (startDate <= effectiveEnd) {
      const cur = new Date(startDate + 'T12:00:00Z');
      let guard = 0;
      while (cur.toISOString().substring(0, 10) <= effectiveEnd && guard < 400) {
        const dStr = cur.toISOString().substring(0, 10);
        if (!getOffDayInfo(dStr, calCfg).isOff) workingDates.push(dStr);
        cur.setUTCDate(cur.getUTCDate() + 1);
        guard++;
      }
    }

    const activeTemplates = (store.templates || []).filter(t => t && t.is_active !== false);
    const byUser = new Map();
    activeTemplates.forEach(t => {
      const uid = Number(t.user_id);
      if (!isAdmin && uid !== Number(req.user.id)) return;
      if (!byUser.has(uid)) byUser.set(uid, []);
      byUser.get(uid).push(t);
    });

    const scorecard = [];
    for (const [uid, items] of byUser.entries()) {
      const uInfo = userMap.get(uid) || { name: `User #${uid}`, role: 'Team Member' };
      const uLeaves = leavesByUser.get(uid) || [];
      const isUserOnLeave = (dStr) => uLeaves.some(lv => dStr >= lv.from && dStr <= lv.to);

      let activeWorkingDays = 0;
      let expectedItems = 0;
      let completedItems = 0;
      let onTimeItems = 0;
      let perfectDays = 0;

      for (const dStr of workingDates) {
        if (isUserOnLeave(dStr)) continue;
        // Only count items that existed on or before this date
        const dueItems = items.filter(it => (!it.created_at || String(it.created_at).substring(0, 10) <= dStr) && isChecklistDue(it, dStr, calCfg));
        if (dueItems.length === 0) continue;

        activeWorkingDays++;
        expectedItems += dueItems.length;
        const uLog = (store.logs && store.logs[dStr] && store.logs[dStr][uid]) || {};
        let dayDone = 0;
        dueItems.forEach(it => {
          const entry = uLog[it.id];
          if (entry && entry.checked) {
            dayDone++;
            completedItems++;
            if (!entry.is_late) onTimeItems++;
          }
        });
        if (dayDone === dueItems.length) perfectDays++;
      }

      const completionRate = expectedItems > 0 ? Math.round((completedItems / expectedItems) * 100) : 0;
      const onTimeRate = completedItems > 0 ? Math.round((onTimeItems / completedItems) * 100) : 0;
      const missedItems = Math.max(0, expectedItems - completedItems);
      const grade = completionRate >= 95 ? 'A+' : completionRate >= 85 ? 'A' : completionRate >= 70 ? 'B' : completionRate >= 50 ? 'C' : 'D';

      scorecard.push({
        user_id: uid,
        name: uInfo.name,
        role: uInfo.role,
        daily_items_count: items.length,
        working_days: activeWorkingDays,
        expected_items: expectedItems,
        completed_items: completedItems,
        missed_items: missedItems,
        completion_rate: completionRate,
        on_time_rate: onTimeRate,
        perfect_days: perfectDays,
        grade
      });
    }

    scorecard.sort((a, b) => b.completion_rate - a.completion_rate || b.on_time_rate - a.on_time_rate);
    res.json({
      error: false,
      period,
      month,
      year,
      rangeStart: startDate,
      rangeEnd: effectiveEnd,
      scorecard
    });
  } catch (err) {
    res.status(500).json({ error: true, message: err.message });
  }
});

// SPA Fallback
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(PORT, () => {
  console.log(`====================================================`);
  console.log(`🚀 Task Manager running on port ${PORT}`);
  console.log(`🔗 URL: http://localhost:${PORT}`);
  console.log(`🗄️  Connected to MySQL database: ${process.env.DB_DATABASE || 'taskify1'}`);
  console.log(`⏰ Automated Cron & Email Engine: ACTIVE (60s cycle)`);
  console.log(`====================================================`);
});
