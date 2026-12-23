import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import multer from 'multer';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import cron from 'node-cron';
import { DatabaseSync } from 'node:sqlite';

const app = express();
const PORT = Number(process.env.PORT || 8787);
const ROOT = process.cwd();
const UPLOAD_DIR = path.join(ROOT, 'uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const db = new DatabaseSync(path.join(ROOT, 'queue.sqlite'));
db.exec('PRAGMA journal_mode = WAL');
db.exec(`
CREATE TABLE IF NOT EXISTS videos (
  id TEXT PRIMARY KEY,
  filename TEXT,
  original_name TEXT NOT NULL,
  caption TEXT NOT NULL,
  cover_filename TEXT,
  drive_file_id TEXT,
  sort_order INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  video_id TEXT NOT NULL,
  account_key TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  container_id TEXT,
  media_id TEXT,
  error TEXT,
  updated_at TEXT NOT NULL,
  UNIQUE(video_id, account_key)
);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`);
try { db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_videos_drive_id ON videos(drive_file_id) WHERE drive_file_id IS NOT NULL'); } catch { }

const allAccountSlots = [
  { key: 'ACCOUNT_1', label: process.env.ACCOUNT_1_LABEL || 'Account 1', igId: process.env.ACCOUNT_1_IG_ID, token: process.env.ACCOUNT_1_TOKEN },
  { key: 'ACCOUNT_2', label: process.env.ACCOUNT_2_LABEL || 'Account 2', igId: process.env.ACCOUNT_2_IG_ID, token: process.env.ACCOUNT_2_TOKEN }
];
const activeKeys = (process.env.ACTIVE_ACCOUNTS || '')
  .split(',')
  .map(s => s.trim().toUpperCase())
  .filter(Boolean);
const selectedAccounts = activeKeys.length
  ? allAccountSlots.filter(a => activeKeys.includes(a.key))
  : allAccountSlots.filter(a => a.igId && a.token);
const accounts = selectedAccounts.length ? selectedAccounts : allAccountSlots;
const API_VERSION = process.env.IG_API_VERSION;
const apiBaseFor = account => (account.token?.startsWith('EAA') ? 'https://graph.facebook.com' : 'https://graph.instagram.com');
const now = () => new Date().toISOString();
const todayStr = () => new Date().toISOString().slice(0, 10);
const setting = (key, fallback = '') => db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value ?? fallback;
const setSetting = (key, value) => db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, String(value));

const GIST_ID = (process.env.STATE_GIST_ID || '').trim();
const GH_TOKEN = (process.env.GITHUB_TOKEN || '').trim();
const GIST_FILE = 'reels-state.json';

async function loadRemoteState() {
  if (!GIST_ID || !GH_TOKEN) return null;
  try {
    const res = await fetch(`https://api.github.com/gists/${encodeURIComponent(GIST_ID)}`, {
      headers: { Authorization: `Bearer ${GH_TOKEN}`, Accept: 'application/vnd.github+json', 'User-Agent': 'reels-automation' }
    });
    if (!res.ok) return null;
    const data = await res.json();
    const raw = data.files?.[GIST_FILE]?.content;
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

async function saveRemoteState() {
  if (!GIST_ID || !GH_TOKEN) return;
  try {
    const publishedRows = db.prepare(`
      SELECT v.drive_file_id, v.original_name, j.media_id, j.account_key, j.updated_at
      FROM videos v
      JOIN jobs j ON j.video_id = v.id
      WHERE v.drive_file_id IS NOT NULL AND j.status = 'published'
      ORDER BY v.sort_order
    `).all();
    const publishedDriveIds = [...new Set(publishedRows.map(r => r.drive_file_id))];
    const publishedItems = publishedRows.map(r => ({
      driveId: r.drive_file_id,
      name: r.original_name,
      mediaId: r.media_id || null,
      accountKey: r.account_key,
      publishedAt: r.updated_at
    }));
    const payload = {
      publishedDriveIds,
      publishedItems,
      autoPaused: setting('auto_paused', '0') === '1',
      dailyDate: setting('daily_date', todayStr()),
      dailyCount: Number(setting('daily_count', '0')) || 0,
      updatedAt: now()
    };
    await fetch(`https://api.github.com/gists/${encodeURIComponent(GIST_ID)}`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${GH_TOKEN}`,
        Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json',
        'User-Agent': 'reels-automation'
      },
      body: JSON.stringify({ files: { [GIST_FILE]: { content: JSON.stringify(payload, null, 2) } } })
    });
  } catch { }
}

let remoteStateLoaded = false;
async function ensureDriveSynced(captionOverride = '') {
  if (!remoteStateLoaded) {
    remoteStateLoaded = true;
    const remote = await loadRemoteState();
    if (remote) {
      if (typeof remote.autoPaused === 'boolean') {
        setSetting('auto_paused', remote.autoPaused ? '1' : '0');
      }
      if (remote.dailyDate === todayStr() && Number.isFinite(remote.dailyCount)) {
        setSetting('daily_date', remote.dailyDate);
        setSetting('daily_count', String(Math.max(Number(setting('daily_count', '0')) || 0, remote.dailyCount)));
      }
      const items = Array.isArray(remote.publishedItems) && remote.publishedItems.length
        ? remote.publishedItems
        : (Array.isArray(remote.publishedDriveIds) ? remote.publishedDriveIds.map(id => ({ driveId: id })) : []);
      if (items.length) {
        const existing = new Set(db.prepare('SELECT drive_file_id FROM videos WHERE drive_file_id IS NOT NULL').all().map(r => r.drive_file_id));
        const insertVideo = db.prepare('INSERT INTO videos(id,filename,original_name,caption,drive_file_id,sort_order,created_at) VALUES(?,?,?,?,?,?,?)');
        const insertJob = db.prepare('INSERT INTO jobs(video_id,account_key,status,media_id,updated_at) VALUES(?,?,?,?,?)');
        let max = db.prepare('SELECT COALESCE(MAX(sort_order), -1) AS n FROM videos').get().n;
        db.exec('BEGIN');
        try {
          for (const item of items) {
            if (!item.driveId || existing.has(item.driveId)) continue;
            existing.add(item.driveId);
            const id = crypto.randomUUID();
            const ts = item.publishedAt || now();
            insertVideo.run(id, null, item.name || `${item.driveId}.mp4`, captionOverride || process.env.DEFAULT_CAPTION || 'AI Reel', item.driveId, ++max, ts);
            for (const a of accounts) insertJob.run(id, a.key, 'published', item.mediaId || null, ts);
          }
          db.exec('COMMIT');
        } catch (e) {
          db.exec('ROLLBACK');
          throw e;
        }
      }
    }
  }

  const pending = db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE status IN ('pending','processing')").get().n;
  if (pending > 0) return;

  const folderId = extractDriveFolderId(setting('drive_folder_id', process.env.GDRIVE_FOLDER_ID || ''));
  const caption = (captionOverride || setting('default_caption', '') || process.env.DEFAULT_CAPTION || '').trim();
  if (!folderId) {
    setSetting('last_message', 'Missing GDRIVE_FOLDER_ID.');
    return;
  }
  if (!caption) {
    setSetting('last_message', 'Set DEFAULT_CAPTION in Render Environment (or enter a caption above and click Sync from Google Drive).');
    return;
  }

  const driveFiles = await listDriveFiles(folderId);
  const existing = new Set(db.prepare('SELECT drive_file_id FROM videos WHERE drive_file_id IS NOT NULL').all().map(r => r.drive_file_id));
  const toAdd = driveFiles.filter(f => !existing.has(f.id));
  if (!toAdd.length) {
    if (!driveFiles.length) setSetting('last_message', 'No .mp4 files found in Google Drive folder. Check folder sharing ("Anyone with the link") and file extensions.');
    return;
  }

  const max = db.prepare('SELECT COALESCE(MAX(sort_order), -1) AS n FROM videos').get().n;
  const insertVideo = db.prepare('INSERT INTO videos(id,filename,original_name,caption,drive_file_id,sort_order,created_at) VALUES(?,?,?,?,?,?,?)');
  const insertJob = db.prepare('INSERT INTO jobs(video_id,account_key,status,updated_at) VALUES(?,?,?,?)');
  db.exec('BEGIN');
  try {
    toAdd.forEach((file, i) => {
      const id = crypto.randomUUID();
      insertVideo.run(id, null, file.name, caption, file.id, max + i + 1, now());
      for (const a of accounts) insertJob.run(id, a.key, 'pending', now());
    });
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

const auth = (req, res, next) => {
  const expected = process.env.ADMIN_KEY;
  const provided = req.headers['x-admin-key'] || req.query.key;
  if (!expected || provided !== expected) return res.status(401).json({ error: 'Unauthorized: check dashboard Admin Key and server .env' });
  next();
};

const extraOrigins = (process.env.CORS_ORIGIN || '').split(',').map(s => s.trim()).filter(Boolean);
app.use(cors({
  origin: (origin, cb) => {
    if (!origin) return cb(null, true);
    if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return cb(null, true);
    if (/^https:\/\/[a-z0-9-]+\.vercel\.app$/i.test(origin)) return cb(null, true);
    if (extraOrigins.includes(origin) || extraOrigins.includes('*')) return cb(null, true);
    cb(new Error(`CORS blocked for origin: ${origin}`));
  }
}));
app.use(express.json({ limit: '2mb' }));

app.get('/health', (_req, res) => res.json({ ok: true }));
app.use('/media', express.static(UPLOAD_DIR, { fallthrough: false, maxAge: '1h' }));

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, UPLOAD_DIR),
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    cb(null, `${crypto.randomUUID()}${ext}`);
  }
});
const upload = multer({
  storage,
  limits: { fileSize: 1024 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (file.fieldname === 'cover') {
      const ok = ['image/jpeg', 'image/png'].includes(file.mimetype) || ['.jpg', '.jpeg', '.png'].includes(ext);
      return cb(ok ? null : new Error('Cover must be a JPG or PNG image'), ok);
    }
    const ok = file.mimetype === 'video/mp4' || ext === '.mp4';
    cb(ok ? null : new Error('Only MP4 files are accepted'), ok);
  }
});

function requireConfig() {
  if (!API_VERSION || API_VERSION.includes('XX')) throw new Error('Set IG_API_VERSION in server/.env to a currently supported version from Meta docs.');
  if (!process.env.PUBLIC_BASE_URL?.startsWith('https://')) throw new Error('Set PUBLIC_BASE_URL to your active HTTPS server URL.');
  if (!accounts.length) throw new Error('No active Instagram accounts configured. Check ACTIVE_ACCOUNTS and credentials in server/.env');
  for (const a of accounts) if (!a.igId || !a.token) throw new Error(`Missing Instagram ID or token for ${a.key} in server/.env`);
}

function getDailyLimit() {
  const v = Number(setting('daily_limit', process.env.DAILY_LIMIT || '5'));
  return Number.isFinite(v) && v >= 1 ? Math.floor(v) : 5;
}

function getDailyCount() {
  const today = todayStr();
  if (setting('daily_date', '') !== today) {
    setSetting('daily_date', today);
    setSetting('daily_count', '0');
    return 0;
  }
  return Number(setting('daily_count', '0')) || 0;
}

function incrementDailyCount() {
  const next = getDailyCount() + 1;
  setSetting('daily_date', todayStr());
  setSetting('daily_count', String(next));
  return next;
}

function extractDriveFolderId(input = '') {
  const s = String(input).trim();
  if (!s) return (process.env.GDRIVE_FOLDER_ID || '').trim();
  const m = s.match(/\/folders\/([a-zA-Z0-9_-]+)/) || s.match(/[?&]id=([a-zA-Z0-9_-]+)/);
  return m ? m[1] : s;
}

async function listDriveFiles(folderId) {
  if (!folderId) throw new Error('Missing Google Drive folder ID or URL.');
  const apiKey = (process.env.GDRIVE_API_KEY || '').trim();
  const files = [];

  if (apiKey) {
    let pageToken = '';
    do {
      const url = new URL('https://www.googleapis.com/drive/v3/files');
      url.searchParams.set('q', `'${folderId}' in parents and trashed = false`);
      url.searchParams.set('fields', 'nextPageToken, files(id, name, mimeType)');
      url.searchParams.set('pageSize', '1000');
      url.searchParams.set('key', apiKey);
      if (pageToken) url.searchParams.set('pageToken', pageToken);
      const res = await fetch(url);
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data.error) throw new Error(data.error?.message || `Google Drive API HTTP ${res.status}`);
      for (const f of data.files || []) {
        if (f.mimeType === 'video/mp4' || /\.mp4$/i.test(f.name || '')) files.push({ id: f.id, name: f.name });
      }
      pageToken = data.nextPageToken || '';
    } while (pageToken);
  } else {
    const res = await fetch(`https://drive.google.com/embeddedfolderview?id=${encodeURIComponent(folderId)}#list`);
    if (!res.ok) throw new Error(`Failed to read public Google Drive folder (HTTP ${res.status}). Make sure sharing is "Anyone with the link".`);
    const html = await res.text();
    const matches = html.matchAll(/href="https:\/\/drive\.google\.com\/file\/d\/([a-zA-Z0-9_-]+)\/[^"]*"[^>]*>[\s\S]*?<div class="flip-entry-title">([^<]+)<\/div>/g);
    for (const m of matches) {
      const name = m[2].trim();
      if (/\.mp4$/i.test(name)) files.push({ id: m[1], name });
    }
  }

  files.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
  return files;
}

async function downloadDriveFile(driveFileId) {
  const apiKey = (process.env.GDRIVE_API_KEY || '').trim();
  let url = apiKey
    ? `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(driveFileId)}?alt=media&key=${encodeURIComponent(apiKey)}`
    : `https://drive.google.com/uc?export=download&id=${encodeURIComponent(driveFileId)}`;

  let res = await fetch(url, { redirect: 'follow' });
  const ct = res.headers.get('content-type') || '';

  if (res.ok && ct.includes('text/html')) {
    const html = await res.text();
    const confirmMatch = html.match(/confirm=([0-9A-Za-z_+-]+)/);
    const uuidMatch = html.match(/name="uuid" value="([^"]+)"/);
    const params = new URLSearchParams({ export: 'download', id: driveFileId, confirm: confirmMatch ? confirmMatch[1] : 't' });
    if (uuidMatch) params.set('uuid', uuidMatch[1]);
    res = await fetch(`https://drive.usercontent.google.com/download?${params.toString()}`, { redirect: 'follow' });
  }

  if (!res.ok) throw new Error(`Google Drive download failed (HTTP ${res.status})`);
  const outCt = res.headers.get('content-type') || '';
  if (outCt.includes('text/html')) throw new Error('Google Drive returned HTML instead of MP4. Check file sharing permissions.');

  const filename = `${crypto.randomUUID()}.mp4`;
  const dest = path.join(UPLOAD_DIR, filename);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length < 1024) throw new Error('Downloaded file from Google Drive was empty or invalid.');
  fs.writeFileSync(dest, buf);
  return filename;
}

async function graph(method, endpoint, account, params = {}) {
  const url = new URL(`${apiBaseFor(account)}/${API_VERSION}/${endpoint}`);
  const body = new URLSearchParams();
  if (method === 'GET') {
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v));
    url.searchParams.set('access_token', account.token);
  } else {
    for (const [k, v] of Object.entries(params)) body.set(k, String(v));
    body.set('access_token', account.token);
  }
  const response = await fetch(url, {
    method,
    headers: method === 'POST' ? { 'Content-Type': 'application/x-www-form-urlencoded' } : undefined,
    body: method === 'POST' ? body : undefined,
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.error) {
    const e = new Error(data.error?.message || `Instagram API HTTP ${response.status}`);
    e.code = data.error?.code;
    e.subcode = data.error?.error_subcode;
    e.status = response.status;
    throw e;
  }
  return data;
}

async function checkQuota(account) {
  const data = await graph('GET', `${account.igId}/content_publishing_limit?fields=quota_usage,config`, account);
  const row = data.data?.[0] ?? data;
  const used = Number(row.quota_usage);
  const total = Number(row.config?.quota_total);
  if (Number.isFinite(used) && Number.isFinite(total) && used >= total) {
    const e = new Error(`Publishing quota exhausted for ${account.label} (${used}/${total}). Queue paused.`);
    e.isQuota = true;
    throw e;
  }
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function publishReel(video, account, job) {
  requireConfig();
  await checkQuota(account);

  const base = process.env.PUBLIC_BASE_URL.replace(/\/$/, '');
  const publicUrl = `${base}/media/${encodeURIComponent(video.filename)}`;
  let containerId = job.container_id;
  if (!containerId) {
    const mediaParams = {
      media_type: 'REELS',
      video_url: publicUrl,
      caption: video.caption,
      share_to_feed: 'true'
    };
    if (video.cover_filename) {
      mediaParams.cover_url = `${base}/media/${encodeURIComponent(video.cover_filename)}`;
    }
    const container = await graph('POST', `${account.igId}/media`, account, mediaParams);
    containerId = container.id;
    db.prepare('UPDATE jobs SET status=?, container_id=?, error=NULL, updated_at=? WHERE id=?')
      .run('processing', containerId, now(), job.id);
  }

  const deadline = Date.now() + 5 * 60 * 1000;
  let status = '';
  while (Date.now() < deadline) {
    const result = await graph('GET', `${containerId}?fields=status_code,status`, account);
    status = result.status_code || '';
    if (status === 'PUBLISHED') {
      db.prepare('UPDATE jobs SET status=?, media_id=?, error=NULL, updated_at=? WHERE id=?')
        .run('published', containerId, now(), job.id);
      return containerId;
    }
    if (status === 'FINISHED') break;
    if (status === 'ERROR' || status === 'EXPIRED') {
      db.prepare('UPDATE jobs SET container_id=NULL, updated_at=? WHERE id=?').run(now(), job.id);
      throw new Error(`Instagram container ${status}: ${result.status || 'No further details'}`);
    }
    await sleep(60000);
  }
  if (status !== 'FINISHED') throw new Error('Timed out waiting for Instagram to finish processing the video. Check the container status before retrying.');

  const published = await graph('POST', `${account.igId}/media_publish`, account, { creation_id: containerId });
  db.prepare('UPDATE jobs SET status=?, media_id=?, error=NULL, updated_at=? WHERE id=?')
    .run('published', published.id, now(), job.id);
  return published.id;
}

function queueRows() {
  return db.prepare(`
    SELECT v.id AS video_id, v.filename, v.original_name, v.caption, v.cover_filename, v.drive_file_id, v.sort_order,
      j.id AS job_id, j.account_key, j.status, j.media_id, j.error, j.updated_at
    FROM videos v JOIN jobs j ON j.video_id=v.id
    ORDER BY v.sort_order, j.account_key
  `).all();
}

let workerBusy = false;
async function processNextBatch() {
  if (workerBusy || setting('running', '0') !== '1') return;
  const nextAt = Number(setting('next_run_at', '0'));
  if (Date.now() < nextAt) return;

  const dailyLimit = getDailyLimit();
  const dailyCount = getDailyCount();
  if (dailyCount >= dailyLimit) {
    setSetting('running', '0');
    setSetting('last_message', `Daily limit reached (${dailyCount}/${dailyLimit} videos today). Next batch tomorrow.`);
    return;
  }

  workerBusy = true;
  try {
    const video = db.prepare(`
      SELECT v.* FROM videos v
      WHERE EXISTS (SELECT 1 FROM jobs j WHERE j.video_id=v.id AND j.status IN ('pending','processing'))
      ORDER BY v.sort_order LIMIT 1
    `).get();

    if (!video) {
      setSetting('running', '0');
      setSetting('last_message', 'Queue completed. All videos have been attempted.');
      return;
    }

    // Download from Google Drive on demand if not yet cached locally
    if (!video.filename && video.drive_file_id) {
      setSetting('last_message', `Downloading ${video.original_name} from Google Drive...`);
      const downloadedName = await downloadDriveFile(video.drive_file_id);
      db.prepare('UPDATE videos SET filename=? WHERE id=?').run(downloadedName, video.id);
      video.filename = downloadedName;
    }

    for (const account of accounts) {
      const job = db.prepare('SELECT * FROM jobs WHERE video_id=? AND account_key=?').get(video.id, account.key);
      if (!job || job.status === 'published' || job.status === 'failed') continue;
      if (!account.igId || !account.token) {
        db.prepare('UPDATE jobs SET status=?, error=?, updated_at=? WHERE id=?')
          .run('failed', `Missing ${account.key} credentials in .env`, now(), job.id);
        continue;
      }
      try {
        await publishReel(video, account, job);
      } catch (err) {
        const msg = err.message || 'Unknown publishing error';
        db.prepare('UPDATE jobs SET status=?, error=?, updated_at=? WHERE id=?')
          .run('failed', msg, now(), job.id);
        setSetting('last_message', `${account.label}: ${msg}`);
        if (err.isQuota || err.status === 429 || err.code === 4 || err.code === 17) {
          setSetting('running', '0');
          setSetting('last_message', `Queue paused due to quota/rate limiting: ${msg}`);
          break;
        }
      }
    }

    const remaining = db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE video_id=? AND status IN ('pending','processing')").get(video.id).n;
    if (remaining === 0) {
      const updatedCount = incrementDailyCount();

      // Remove temporary Drive download once all accounts for this video are published
      const failedCount = db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE video_id=? AND status='failed'").get(video.id).n;
      if (failedCount === 0 && video.drive_file_id && video.filename) {
        try { fs.unlinkSync(path.join(UPLOAD_DIR, video.filename)); } catch { }
        db.prepare('UPDATE videos SET filename=NULL WHERE id=?').run(video.id);
      }
      await saveRemoteState();

      if (setting('running', '0') === '1') {
        if (updatedCount >= dailyLimit) {
          setSetting('running', '0');
          setSetting('last_message', `Daily limit reached (${updatedCount}/${dailyLimit} videos today). Next batch tomorrow.`);
        } else {
          const intervalSec = process.env.INTERVAL_SECONDS
            ? Math.max(5, Number(process.env.INTERVAL_SECONDS))
            : Math.max(5, Number(process.env.INTERVAL_MINUTES || 0.5) * 60);
          setSetting('next_run_at', Date.now() + intervalSec * 1000);
          setSetting('last_message', `Video ${video.sort_order + 1} attempted (${updatedCount}/${dailyLimit} today). Next batch in ${intervalSec} seconds.`);
        }
      }
    }
  } catch (err) {
    setSetting('running', '0');
    setSetting('last_message', err.message);
  } finally {
    workerBusy = false;
  }
}

setInterval(() => { processNextBatch().catch(err => setSetting('last_message', err.message)); }, 10000);

// Built-in daily cron (default 09:00 UTC; override with DAILY_CRON in .env)
const dailyCron = process.env.DAILY_CRON || '0 9 * * *';
cron.schedule(dailyCron, () => {
  try {
    requireConfig();
    const pending = db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE status IN ('pending','processing')").get().n;
    if (pending > 0 && getDailyCount() < getDailyLimit()) {
      setSetting('running', '1');
      setSetting('next_run_at', Date.now());
      setSetting('last_message', 'Daily batch started automatically.');
      processNextBatch();
    }
  } catch (err) {
    setSetting('last_message', err.message);
  }
});

app.get('/api/status', auth, async (_req, res) => {
  try {
    await ensureDriveSynced();
  } catch (e) {
    setSetting('last_message', `Auto-sync error: ${e.message}`);
  }
  const videos = db.prepare('SELECT id, original_name, caption, cover_filename, drive_file_id, sort_order, created_at FROM videos ORDER BY sort_order').all();
  const jobs = queueRows();
  res.json({
    running: setting('running', '0') === '1',
    autoPaused: setting('auto_paused', '0') === '1',
    nextRunAt: Number(setting('next_run_at', '0')),
    lastMessage: setting('last_message', 'Queue ready.'),
    dailyLimit: getDailyLimit(),
    dailyCount: getDailyCount(),
    driveFolderId: setting('drive_folder_id', process.env.GDRIVE_FOLDER_ID || ''),
    defaultCaption: setting('default_caption', process.env.DEFAULT_CAPTION || ''),
    videos,
    jobs,
    accounts: accounts.map(a => ({ key: a.key, label: a.label, configured: Boolean(a.igId && a.token) }))
  });
});

app.get('/api/insights', auth, async (_req, res) => {
  try {
    const items = [];
    const totals = { views: 0, likes: 0, comments: 0, shares: 0, saved: 0, reach: 0 };

    for (const account of accounts) {
      if (!account.igId || !account.token) continue;
      const mediaRes = await graph('GET', `${account.igId}/media`, account, {
        fields: 'id,caption,like_count,comments_count,media_type,permalink,timestamp',
        limit: '25'
      });
      const list = Array.isArray(mediaRes.data) ? mediaRes.data : [];
      for (const m of list) {
        let views = 0, reach = 0, saved = 0, shares = 0;
        try {
          const ins = await graph('GET', `${m.id}/insights`, account, { metric: 'views,reach,saved,shares' });
          for (const entry of ins.data || []) {
            const val = entry.values?.[0]?.value ?? 0;
            if (entry.name === 'views') views = val;
            if (entry.name === 'reach') reach = val;
            if (entry.name === 'saved') saved = val;
            if (entry.name === 'shares') shares = val;
          }
        } catch {
          // Insights may be unavailable for very new media or missing insight scope
        }
        const likes = Number(m.like_count || 0);
        const comments = Number(m.comments_count || 0);
        totals.views += views;
        totals.likes += likes;
        totals.comments += comments;
        totals.shares += shares;
        totals.saved += saved;
        totals.reach += reach;
        items.push({
          id: m.id,
          accountLabel: account.label,
          mediaType: m.media_type,
          permalink: m.permalink,
          timestamp: m.timestamp,
          caption: m.caption || '',
          views,
          likes,
          comments,
          shares,
          saved,
          reach
        });
      }
    }
    res.json({ ok: true, totals, items });
  } catch (err) {
    res.status(400).json({ error: err.message || 'Failed to fetch Instagram insights' });
  }
});

app.post('/api/sync-drive', auth, async (req, res) => {
  try {
    const folderId = extractDriveFolderId(req.body.folderUrl);
    const caption = String(req.body.caption || '').trim();
    if (!caption) return res.status(400).json({ error: 'Enter a caption before syncing Google Drive.' });
    if (req.body.dailyLimit) setSetting('daily_limit', Math.max(1, Math.floor(Number(req.body.dailyLimit))));
    setSetting('drive_folder_id', folderId);
    setSetting('default_caption', caption);

    const driveFiles = await listDriveFiles(folderId);
    if (!driveFiles.length) return res.status(404).json({ error: 'No .mp4 files found in that Google Drive folder.' });

    const existing = new Set(db.prepare('SELECT drive_file_id FROM videos WHERE drive_file_id IS NOT NULL').all().map(r => r.drive_file_id));
    const toAdd = driveFiles.filter(f => !existing.has(f.id));

    const max = db.prepare('SELECT COALESCE(MAX(sort_order), -1) AS n FROM videos').get().n;
    const insertVideo = db.prepare('INSERT INTO videos(id,filename,original_name,caption,drive_file_id,sort_order,created_at) VALUES(?,?,?,?,?,?,?)');
    const insertJob = db.prepare('INSERT INTO jobs(video_id,account_key,status,updated_at) VALUES(?,?,?,?)');

    db.exec('BEGIN');
    try {
      toAdd.forEach((file, i) => {
        const id = crypto.randomUUID();
        insertVideo.run(id, null, file.name, caption, file.id, max + i + 1, now());
        for (const a of accounts) insertJob.run(id, a.key, 'pending', now());
      });
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }

    setSetting('last_message', `Synced ${toAdd.length} new MP4(s) from Google Drive (${driveFiles.length} total found).`);
    res.json({ totalFound: driveFiles.length, added: toAdd.length, skipped: driveFiles.length - toAdd.length });
  } catch (err) {
    res.status(400).json({ error: err.message || 'Google Drive sync failed' });
  }
});

const uploadFields = upload.fields([{ name: 'videos', maxCount: 50 }, { name: 'cover', maxCount: 1 }]);

app.post('/api/upload', auth, uploadFields, (req, res) => {
  const videoFiles = req.files?.videos || [];
  const coverFile = req.files?.cover?.[0] || null;
  const cleanup = () => {
    for (const file of videoFiles) { try { fs.unlinkSync(file.path); } catch { } }
    if (coverFile) { try { fs.unlinkSync(coverFile.path); } catch { } }
  };

  const caption = String(req.body.caption || '').trim();
  if (!caption) {
    cleanup();
    return res.status(400).json({ error: 'Enter the fixed caption before uploading.' });
  }
  if (!videoFiles.length) {
    cleanup();
    return res.status(400).json({ error: 'Select at least one MP4 video.' });
  }
  const max = db.prepare('SELECT COALESCE(MAX(sort_order), -1) AS n FROM videos').get().n;
  const insertVideo = db.prepare('INSERT INTO videos(id,filename,original_name,caption,cover_filename,sort_order,created_at) VALUES(?,?,?,?,?,?,?)');
  const insertJob = db.prepare('INSERT INTO jobs(video_id,account_key,status,updated_at) VALUES(?,?,?,?)');
  db.exec('BEGIN');
  try {
    videoFiles.forEach((file, i) => {
      const id = crypto.randomUUID();
      insertVideo.run(id, file.filename, file.originalname, caption, coverFile ? coverFile.filename : null, max + i + 1, now());
      for (const a of accounts) insertJob.run(id, a.key, 'pending', now());
    });
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    cleanup();
    throw err;
  }
  res.json({ uploaded: videoFiles.length, hasCover: Boolean(coverFile) });
});

async function startQueueHandler(req, res) {
  try {
    requireConfig();
    await ensureDriveSynced();
  } catch (e) { return res.status(400).json({ error: e.message }); }

  const isDailyCron = req.path === '/api/run-daily';
  if (isDailyCron && setting('auto_paused', '0') === '1') {
    setSetting('last_message', 'Daily auto-upload skipped because Auto-Upload is paused.');
    return res.json({ ok: true, skipped: true, reason: 'Auto-upload is paused from dashboard.' });
  }
  if (!isDailyCron && setting('auto_paused', '0') === '1') {
    setSetting('auto_paused', '0');
    await saveRemoteState();
  }

  const limit = getDailyLimit();
  const countToday = getDailyCount();
  if (countToday >= limit) {
    return res.status(400).json({ error: `Daily limit reached (${countToday}/${limit} today).` });
  }
  const count = db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE status IN ('pending','processing')").get().n;
  if (!count) {
    const failedCount = db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE status='failed'").get().n;
    const msg = failedCount
      ? 'No pending videos. Click "Retry failed" first or sync/upload new videos.'
      : 'No pending videos. Sync Google Drive, upload videos, or set DEFAULT_CAPTION in .env.';
    return res.status(400).json({ error: msg });
  }
  setSetting('running', '1');
  setSetting('next_run_at', Date.now());
  setSetting('last_message', `Queue started (${countToday}/${limit} done today).`);
  processNextBatch();
  res.json({ ok: true, dailyCount: countToday, dailyLimit: limit });
}

app.post('/api/start', auth, startQueueHandler);
app.post('/api/run-daily', auth, startQueueHandler);
app.get('/api/run-daily', auth, startQueueHandler);

app.post('/api/auto-pause', auth, async (req, res) => {
  const paused = Boolean(req.body?.paused);
  setSetting('auto_paused', paused ? '1' : '0');
  if (paused) setSetting('running', '0');
  setSetting('last_message', paused ? 'Daily auto-upload paused. Click Resume Auto-Upload when ready.' : 'Daily auto-upload resumed (09:00 AM IST).');
  await saveRemoteState();
  res.json({ ok: true, autoPaused: paused });
});

app.post('/api/pause', auth, (_req, res) => {
  setSetting('running', '0');
  setSetting('last_message', 'Queue paused by user.');
  res.json({ ok: true });
});

app.post('/api/retry-failed', auth, (_req, res) => {
  db.prepare("UPDATE jobs SET status='pending', error=NULL, updated_at=? WHERE status='failed'").run(now());
  setSetting('last_message', 'Failed jobs reset to pending. Review successful posts before restarting.');
  res.json({ ok: true });
});

app.post('/api/reset', auth, (_req, res) => {
  if (setting('running', '0') === '1') return res.status(400).json({ error: 'Pause the queue before resetting.' });
  const rows = db.prepare('SELECT filename, cover_filename FROM videos').all();
  db.exec('DELETE FROM jobs; DELETE FROM videos;');
  const toDelete = new Set();
  for (const r of rows) {
    if (r.filename) toDelete.add(r.filename);
    if (r.cover_filename) toDelete.add(r.cover_filename);
  }
  for (const f of toDelete) { try { fs.unlinkSync(path.join(UPLOAD_DIR, f)); } catch { } }
  setSetting('next_run_at', '0');
  setSetting('last_message', 'Queue cleared.');
  res.json({ ok: true });
});

app.use((err, _req, res, _next) => {
  res.status(400).json({ error: err.message || 'Request failed' });
});

async function autoStartOnBoot() {
  try {
    requireConfig();
    await ensureDriveSynced();
    if (setting('auto_paused', '0') === '1') return;
    const limit = getDailyLimit();
    const countToday = getDailyCount();
    const pending = db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE status IN ('pending','processing')").get().n;
    if (pending > 0 && countToday < limit && setting('running', '0') !== '1') {
      setSetting('running', '1');
      setSetting('next_run_at', Date.now());
      setSetting('last_message', `Auto-started today's batch (${countToday}/${limit} done today).`);
      processNextBatch();
    }
  } catch (err) {
    setSetting('last_message', err.message);
  }
}

app.listen(PORT, () => {
  console.log(`Reels Drive automation server running at http://localhost:${PORT}`);
  autoStartOnBoot();
});
