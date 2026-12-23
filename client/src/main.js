import './style.css';

const DEFAULT_DRIVE_URL = 'https://drive.google.com/drive/folders/1kocgFg0rzsMCtXsrWiOH_oditWshBpbV?usp=drive_link';

const root = document.querySelector('#root');
root.innerHTML = `
  <main class="shell">
    <header>
      <div>
        <p class="eyebrow">GOOGLE DRIVE &rarr; INSTAGRAM</p>
        <h1>Reels Daily Publisher</h1>
        <p id="header-sub" class="sub">Instagram Creator &middot; 5 Reels / day &middot; Auto-sync from Google Drive</p>
      </div>
      <span id="conn-pill" class="pill"><span class="dot"></span>Disconnected</span>
    </header>

    <section class="panel config">
      <h2>Connection</h2>
      <div class="grid-2">
        <label>Backend URL
          <input id="api" value="http://localhost:8787" placeholder="http://localhost:8787">
        </label>
        <label>Admin key
          <div class="input-wrap">
            <input id="key" type="password" placeholder="Same ADMIN_KEY from server/.env">
            <button id="toggle-key" type="button" class="toggle-key">Show</button>
          </div>
        </label>
      </div>
      <div class="row-inline">
        <button id="connect" class="secondary">Connect / Refresh</button>
        <span id="connection" class="muted">Enter your Admin Key and connect.</span>
      </div>
    </section>

    <section class="panel">
      <h2>1. Sync from Google Drive (1,000+ Reels)</h2>
      <div class="grid-2">
        <label>Google Drive Folder URL or ID
          <input id="drive-url" value="${DEFAULT_DRIVE_URL}" placeholder="https://drive.google.com/drive/folders/...">
        </label>
        <label>Daily upload limit (Reels / day)
          <input id="daily-limit" type="number" min="1" max="50" value="5">
        </label>
      </div>
      <label>Fixed caption for synced Reels
        <textarea id="caption" rows="3" placeholder="Enter the caption for your Reels"></textarea>
      </label>
      <div class="row-inline">
        <button id="sync-drive" disabled>Sync from Google Drive</button>
        <span class="muted">Lists .mp4 files from Drive without duplicates and downloads 1 by 1 when posting.</span>
      </div>
    </section>

    <section class="panel">
      <h2>2. Or upload local MP4s</h2>
      <label id="dropzone" class="filebox">Choose or drag &amp; drop MP4 files
        <input id="files" type="file" accept="video/mp4,.mp4" multiple>
      </label>
      <label id="cover-dropzone" class="filebox">Reel cover image (optional, JPG / PNG)
        <input id="cover" type="file" accept="image/jpeg,image/png,.jpg,.jpeg,.png">
      </label>
      <div id="cover-preview-wrap" class="cover-preview hidden">
        <img id="cover-preview" alt="Reel cover preview">
        <span id="cover-name" class="muted"></span>
        <button id="clear-cover" type="button" class="secondary small-btn">Remove cover</button>
      </div>
      <div class="row-inline">
        <button id="upload" disabled>Upload and add to queue</button>
        <span id="filecount" class="muted">No files selected</span>
      </div>
    </section>

    <section class="panel">
      <div class="sectionhead">
        <h2>3. Publishing queue &amp; Auto-Pilot</h2>
        <div class="pill-group">
          <span id="auto-pill" class="pill"><span class="dot"></span>Auto-Upload: Active</span>
          <span id="state" class="pill"><span class="dot"></span>Stopped</span>
        </div>
      </div>

      <div class="stats stats-6">
        <div><b id="today">0 / 5</b><small>Today&apos;s batch</small></div>
        <div><b id="done">0</b><small>Uploaded (All time)</small></div>
        <div><b id="pending">0</b><small>Remaining</small></div>
        <div><b id="views">&mdash;</b><small>Total Views</small></div>
        <div><b id="likes">&mdash;</b><small>Total Likes</small></div>
        <div><b id="comments">&mdash;</b><small>Comments</small></div>
        <div class="hidden"><b id="failed">0</b></div>
      </div>

      <div class="actions">
        <button id="toggle-auto" class="secondary" disabled>Pause Auto-Upload</button>
        <button id="start" disabled>Start today&apos;s batch</button>
        <button id="stop" class="danger hidden">Stop queue</button>
        <button id="retry" class="secondary" disabled>Retry failed</button>
        <button id="reset" class="ghost-danger" disabled>Clear queue</button>
      </div>

      <div id="message" class="status-banner">Connect to load queue.</div>
      <div id="accounts" class="accounts"></div>
      <div id="next-batch" class="next-batch"></div>
      <div id="queue" class="queue"></div>
    </section>

    <section class="panel">
      <div class="sectionhead">
        <h2>4. Published Reels &amp; Instagram Stats</h2>
        <button id="refresh-insights" class="secondary small-btn" disabled>Refresh Stats</button>
      </div>
      <div id="insights-list" class="queue">
        <p class="muted">Connect to load views, likes, and comments from Instagram.</p>
      </div>
    </section>

    <footer>Videos synced from Google Drive are downloaded temporarily only when it is their turn to publish and removed immediately after.</footer>
  </main>
  <div id="toast" class="toast hidden"></div>
`;

const $ = id => document.getElementById(id);
let lastStatus = null;
let toastTimer = null;

const defaultApi = import.meta.env.VITE_API_URL || 'http://localhost:8787';
const savedApi = localStorage.getItem('reels_api_url');
$('api').value = savedApi || defaultApi;
const savedKey = sessionStorage.getItem('reels_admin_key');
if (savedKey) $('key').value = savedKey;

const api = () => $('api').value.trim().replace(/\/$/, '');
const headers = () => ({ 'x-admin-key': $('key').value });

function esc(s = '') {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function showToast(msg, type = 'info') {
  const el = $('toast');
  el.textContent = msg;
  el.className = `toast ${type}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 3500);
}

async function request(path, options = {}) {
  const res = await fetch(api() + path, {
    ...options,
    headers: { ...headers(), ...(options.headers || {}) }
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

async function withLoading(btn, loadingText, fn) {
  const prevHtml = btn.innerHTML;
  const prevDisabled = btn.disabled;
  btn.disabled = true;
  btn.innerHTML = `<span class="spinner"></span><span>${esc(loadingText)}</span>`;
  try {
    return await fn();
  } finally {
    btn.innerHTML = prevHtml;
    btn.disabled = prevDisabled;
    updateControls();
  }
}

function formatCountdown(targetMs) {
  const diff = Math.max(0, Math.ceil((targetMs - Date.now()) / 1000));
  if (!diff) return 'soon';
  const m = Math.floor(diff / 60);
  const s = diff % 60;
  return m > 0 ? `${m}m ${String(s).padStart(2, '0')}s` : `${s}s`;
}

function renderStatusBanner() {
  if (!lastStatus) return;
  const s = lastStatus;
  let text = s.lastMessage || 'Queue ready.';
  if (s.running && s.nextRunAt && s.nextRunAt > Date.now()) {
    text += ` Next batch in ${formatCountdown(s.nextRunAt)} (${new Date(s.nextRunAt).toLocaleTimeString()}).`;
  }
  $('message').textContent = text;
}

function updateControls() {
  const s = lastStatus;
  const connected = Boolean(s);
  $('upload').disabled = !connected || !$('files').files.length;
  $('sync-drive').disabled = !connected;
  $('toggle-auto').disabled = !connected;
  $('refresh-insights').disabled = !connected;

  if (!connected) {
    $('start').disabled = true;
    $('start').innerHTML = "Start today's batch";
    $('stop').classList.add('hidden');
    $('retry').disabled = true;
    $('reset').disabled = true;
    return;
  }

  $('toggle-auto').textContent = s.autoPaused ? 'Resume Auto-Upload' : 'Pause Auto-Upload';

  const pendingCount = s.jobs.filter(j => j.status === 'pending' || j.status === 'processing').length;
  const failedCount = s.jobs.filter(j => j.status === 'failed').length;
  const limitReached = s.dailyCount >= s.dailyLimit;

  if (s.running) {
    $('start').disabled = true;
    $('start').innerHTML = '<span class="spinner"></span><span>Running...</span>';
    $('stop').classList.remove('hidden');
    $('stop').disabled = false;
    $('retry').disabled = true;
    $('reset').disabled = true;
  } else {
    $('start').innerHTML = limitReached ? 'Daily limit reached' : "Start today's batch";
    $('start').disabled = pendingCount === 0 || limitReached;
    $('stop').classList.add('hidden');
    $('retry').disabled = failedCount === 0;
    $('reset').disabled = s.videos.length === 0;
  }
}

let insightsLoaded = false;
async function loadInsights(silent = true) {
  if (!$('key').value.trim()) return;
  try {
    const res = await request('/api/insights');
    insightsLoaded = true;
    const fmt = n => Number(n || 0).toLocaleString();
    $('views').textContent = fmt(res.totals.views);
    $('likes').textContent = fmt(res.totals.likes);
    $('comments').textContent = fmt(res.totals.comments);

    if (!res.items.length) {
      $('insights-list').innerHTML = '<p class="muted">No Reels published to Instagram yet.</p>';
      return;
    }
    $('insights-list').innerHTML = res.items.map(m => `
      <div class="video">
        <div class="video-title">
          <b>${esc(new Date(m.timestamp).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }))}</b>
          ${m.permalink ? `<a class="pill cover-pill link-pill" href="${esc(m.permalink)}" target="_blank" rel="noopener">View on Instagram &nearr;</a>` : ''}
        </div>
        ${m.caption ? `<p class="caption-preview">${esc(m.caption)}</p>` : ''}
        <div class="jobrow">
          <span class="status published">Views: ${fmt(m.views)}</span>
          <span class="status pending">Likes: ${fmt(m.likes)}</span>
          <span class="status pending">Comments: ${fmt(m.comments)}</span>
          <span class="status pending">Shares: ${fmt(m.shares)}</span>
          <span class="status pending">Saved: ${fmt(m.saved)}</span>
        </div>
      </div>
    `).join('');
  } catch (e) {
    $('insights-list').innerHTML = `<p class="muted">Could not load Instagram stats: ${esc(e.message)}</p>`;
    if (!silent) showToast(e.message, 'error');
  }
}

async function refresh(silent = false) {
  if (!$('key').value.trim()) {
    if (!silent) showToast('Enter your Admin Key first.', 'error');
    return;
  }
  try {
    const s = await request('/api/status');
    lastStatus = s;
    localStorage.setItem('reels_api_url', api());
    sessionStorage.setItem('reels_admin_key', $('key').value);

    $('conn-pill').innerHTML = '<span class="dot"></span>Connected';
    $('conn-pill').className = 'pill green';
    $('connection').textContent = `Connected to ${api()} (${s.videos.length} total videos in queue)`;

    $('state').innerHTML = `<span class="dot"></span>${s.running ? 'Running' : 'Stopped'}`;
    $('state').className = `pill ${s.running ? 'green' : ''}`;

    $('auto-pill').innerHTML = `<span class="dot"></span>Auto-Upload: ${s.autoPaused ? 'Paused' : 'Active'}`;
    $('auto-pill').className = `pill ${s.autoPaused ? 'amber' : 'green'}`;

    if (!$('caption').value.trim() && s.defaultCaption) $('caption').value = s.defaultCaption;
    if (s.driveFolderId && !$('drive-url').dataset.edited) $('drive-url').value = s.driveFolderId;

    const pendingCount = s.jobs.filter(j => j.status === 'pending' || j.status === 'processing').length;
    const doneCount = s.jobs.filter(j => j.status === 'published').length;
    const failedCount = s.jobs.filter(j => j.status === 'failed').length;

    $('today').textContent = `${s.dailyCount} / ${s.dailyLimit}`;
    $('pending').textContent = pendingCount;
    $('done').textContent = doneCount;
    $('failed').textContent = failedCount;

    if (!insightsLoaded) loadInsights(true);

    renderStatusBanner();
    updateControls();

    const accountLabels = new Map(s.accounts.map(a => [a.key, a.label]));
    const acctText = s.accounts.length === 1 ? '1 Creator account' : `${s.accounts.length} Creator accounts`;
    $('header-sub').innerHTML = `${esc(acctText)} &middot; ${s.dailyLimit} Reels / day &middot; Auto-sync from Google Drive`;
    $('accounts').innerHTML = s.accounts
      .map(a => `<span class="account ${a.configured ? 'ok' : 'bad'}">${esc(a.label)} &middot; ${a.configured ? 'configured' : 'missing credentials'}</span>`)
      .join('');

    const groups = new Map();
    for (const j of s.jobs) {
      if (!groups.has(j.video_id)) {
        groups.set(j.video_id, { name: j.original_name, caption: j.caption, cover: j.cover_filename, drive: j.drive_file_id, sort: j.sort_order, jobs: [] });
      }
      groups.get(j.video_id).jobs.push(j);
    }

    const allVideos = [...groups.values()];
    const pendingVideos = allVideos.filter(v => v.jobs.some(j => j.status === 'pending' || j.status === 'processing'));
    const nextBatch = pendingVideos.slice(0, s.dailyLimit);
    const nextLabel = s.dailyCount >= s.dailyLimit ? 'Scheduled for Tomorrow (09:00 AM IST)' : 'Next Batch to Upload';
    $('next-batch').innerHTML = nextBatch.length
      ? `<div class="next-box">
          <div class="next-head"><b>${nextLabel}</b><span class="pill cover-pill">${nextBatch.length} Reels</span></div>
          <ol class="next-list">${nextBatch.map(v => `<li>${esc(v.name)}</li>`).join('')}</ol>
        </div>`
      : '';

    const activeFirst = [
      ...allVideos.filter(v => v.jobs.some(j => j.status !== 'published')),
      ...allVideos.filter(v => v.jobs.every(j => j.status === 'published')).slice(-10)
    ].slice(0, 50);

    const note = allVideos.length > 50 ? `<p class="muted">Showing next ${activeFirst.length} of ${allVideos.length} queued videos.</p>` : '';

    $('queue').innerHTML = note + (activeFirst.map(v => `
      <div class="video">
        <div class="video-title">
          <b>${String(v.sort + 1).padStart(2, '0')}. ${esc(v.name)}</b>
          <span>
            ${v.drive ? '<span class="pill cover-pill">Drive</span>' : ''}
            ${v.cover ? '<span class="pill cover-pill">Cover attached</span>' : ''}
          </span>
        </div>
        <p class="caption-preview">${esc(v.caption)}</p>
        <div class="jobrow">
          ${v.jobs.map(j => {
            const label = accountLabels.get(j.account_key) || j.account_key.replace('_', ' ');
            const spin = j.status === 'processing' ? '<span class="spinner"></span>' : '';
            return `<span class="status ${esc(j.status)}">${spin}${esc(label)}: ${esc(j.status)}${j.error ? ' &mdash; ' + esc(j.error) : ''}</span>`;
          }).join('')}
        </div>
      </div>
    `).join('') || '<p class="muted">No videos in queue yet. Sync from Google Drive above.</p>');
  } catch (e) {
    lastStatus = null;
    $('conn-pill').innerHTML = '<span class="dot"></span>Disconnected';
    $('conn-pill').className = 'pill';
    $('connection').textContent = e.message;
    updateControls();
    if (!silent) showToast(e.message, 'error');
  }
}

$('toggle-key').onclick = () => {
  const input = $('key');
  const isPass = input.type === 'password';
  input.type = isPass ? 'text' : 'password';
  $('toggle-key').textContent = isPass ? 'Hide' : 'Show';
};

function updateFileSelection() {
  const n = $('files').files.length;
  $('filecount').textContent = n ? `${n} MP4 file(s) selected` : 'No files selected';
  updateControls();
}

$('files').addEventListener('change', updateFileSelection);

const dropzone = $('dropzone');
['dragenter', 'dragover'].forEach(evt => {
  dropzone.addEventListener(evt, e => {
    e.preventDefault();
    e.stopPropagation();
    dropzone.classList.add('dragover');
  });
});
['dragleave', 'drop'].forEach(evt => {
  dropzone.addEventListener(evt, e => {
    e.preventDefault();
    e.stopPropagation();
    dropzone.classList.remove('dragover');
  });
});
dropzone.addEventListener('drop', e => {
  const dropped = [...(e.dataTransfer?.files || [])];
  const mp4s = dropped.filter(f => f.type === 'video/mp4' || f.name.toLowerCase().endsWith('.mp4'));
  if (!mp4s.length) {
    showToast('Only MP4 files are supported.', 'error');
    return;
  }
  if (mp4s.length < dropped.length) {
    showToast(`Skipped ${dropped.length - mp4s.length} non-MP4 file(s).`, 'info');
  }
  const dt = new DataTransfer();
  mp4s.forEach(f => dt.items.add(f));
  $('files').files = dt.files;
  updateFileSelection();
});

function updateCoverPreview() {
  const file = $('cover').files[0];
  const wrap = $('cover-preview-wrap');
  if (!file) {
    wrap.classList.add('hidden');
    $('cover-preview').removeAttribute('src');
    $('cover-name').textContent = '';
    return;
  }
  $('cover-preview').src = URL.createObjectURL(file);
  $('cover-name').textContent = file.name;
  wrap.classList.remove('hidden');
}

$('cover').addEventListener('change', updateCoverPreview);
$('clear-cover').onclick = () => {
  $('cover').value = '';
  updateCoverPreview();
};

const coverDrop = $('cover-dropzone');
['dragenter', 'dragover'].forEach(evt => {
  coverDrop.addEventListener(evt, e => {
    e.preventDefault();
    e.stopPropagation();
    coverDrop.classList.add('dragover');
  });
});
['dragleave', 'drop'].forEach(evt => {
  coverDrop.addEventListener(evt, e => {
    e.preventDefault();
    e.stopPropagation();
    coverDrop.classList.remove('dragover');
  });
});
coverDrop.addEventListener('drop', e => {
  const dropped = [...(e.dataTransfer?.files || [])];
  const img = dropped.find(f => ['image/jpeg', 'image/png'].includes(f.type) || /\.(jpe?g|png)$/i.test(f.name));
  if (!img) {
    showToast('Cover must be a JPG or PNG image.', 'error');
    return;
  }
  const dt = new DataTransfer();
  dt.items.add(img);
  $('cover').files = dt.files;
  updateCoverPreview();
});

$('connect').onclick = () => withLoading($('connect'), 'Connecting...', () => refresh(false));

$('sync-drive').onclick = () => withLoading($('sync-drive'), 'Syncing Drive...', async () => {
  const folderUrl = $('drive-url').value.trim();
  const caption = $('caption').value.trim();
  const dailyLimit = Number($('daily-limit').value || 5);
  if (!folderUrl) throw new Error('Enter a Google Drive folder URL or ID.');
  if (!caption) throw new Error('Enter a caption before syncing.');
  const res = await request('/api/sync-drive', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ folderUrl, caption, dailyLimit })
  });
  await refresh(true);
  showToast(`Synced ${res.added} new MP4(s) (${res.totalFound} total in Drive).`, 'success');
}).catch(e => showToast(e.message, 'error'));

$('upload').onclick = () => withLoading($('upload'), 'Uploading...', async () => {
  const files = $('files').files;
  if (!files.length) throw new Error('Select MP4 files.');
  if (!$('caption').value.trim()) throw new Error('Enter the fixed caption.');
  const form = new FormData();
  form.append('caption', $('caption').value);
  for (const f of files) form.append('videos', f);
  const coverFile = $('cover').files[0];
  if (coverFile) form.append('cover', coverFile);
  const res = await request('/api/upload', { method: 'POST', body: form });
  $('files').value = '';
  $('cover').value = '';
  updateCoverPreview();
  $('filecount').textContent = 'No files selected';
  await refresh(true);
  showToast(`Added ${res.uploaded} video(s)${res.hasCover ? ' with cover' : ''} to queue.`, 'success');
}).catch(e => showToast(e.message, 'error'));

$('toggle-auto').onclick = () => withLoading($('toggle-auto'), 'Updating...', async () => {
  const nextPaused = !lastStatus?.autoPaused;
  await request('/api/auto-pause', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ paused: nextPaused })
  });
  await refresh(true);
  showToast(nextPaused ? 'Daily auto-upload paused.' : 'Daily auto-upload resumed.', 'info');
}).catch(e => showToast(e.message, 'error'));

$('refresh-insights').onclick = () => withLoading($('refresh-insights'), 'Refreshing...', () => loadInsights(false));

$('start').onclick = () => withLoading($('start'), 'Starting...', async () => {
  await request('/api/start', { method: 'POST' });
  await refresh(true);
  showToast("Today's batch started.", 'success');
}).catch(e => showToast(e.message, 'error'));

$('stop').onclick = () => withLoading($('stop'), 'Stopping...', async () => {
  await request('/api/pause', { method: 'POST' });
  await refresh(true);
  showToast('Queue stopped.', 'info');
}).catch(e => showToast(e.message, 'error'));

$('retry').onclick = () => {
  if (!confirm('Retry failed jobs only? Successful posts will not be repeated.')) return;
  withLoading($('retry'), 'Resetting failed...', async () => {
    await request('/api/retry-failed', { method: 'POST' });
    await refresh(true);
    showToast('Failed jobs reset to pending.', 'info');
  }).catch(e => showToast(e.message, 'error'));
};

$('reset').onclick = () => {
  if (!confirm('Clear all videos and jobs from the queue?')) return;
  withLoading($('reset'), 'Clearing...', async () => {
    await request('/api/reset', { method: 'POST' });
    await refresh(true);
    showToast('Queue cleared.', 'info');
  }).catch(e => showToast(e.message, 'error'));
};

if (savedKey) refresh(true);
setInterval(() => { if ($('key').value.trim()) refresh(true); }, 5000);
setInterval(renderStatusBanner, 1000);
