'use strict';

/* ------------------------------------------------------------------ */
/* state + refs                                                        */
/* ------------------------------------------------------------------ */
const $ = (s) => document.querySelector(s);
const audio = $('#audio');
const tracks = new Map();          // token -> payload
let queue = [];                    // ordered tokens (play order)
let currentToken = null;
let searchES = null;
let sources = [];
let activeAlbumToken = null;
let searchResults = [];
let albumRequest = null;

/* landmark shortcuts */
document.querySelectorAll('.skip-link').forEach(link => {
  link.addEventListener('click', event => {
    const target = $(link.getAttribute('href'));
    if (!target) return;
    // 只移动焦点，不改专辑路由，避免跳转路标时退出专辑。
    event.preventDefault();
    target.focus();
    target.scrollIntoView({block: 'nearest'});
  });
});
/* end landmark shortcuts */

/* ------------------------------------------------------------------ */
/* sources / chips                                                     */
/* ------------------------------------------------------------------ */
function readSearchPreferences() {
  try { return JSON.parse(localStorage.getItem('musicdl.searchPreferences')) || {}; }
  catch { return {}; }
}
function saveSearchPreferences() {
  if (!sources.length) return;
  const platforms = Object.fromEntries([...document.querySelectorAll('#musicSources input, #audioSources input')]
    .map(box => [box.value, box.checked]));
  const category = document.querySelector('input[name="category"]:checked').value;
  try { localStorage.setItem('musicdl.searchPreferences', JSON.stringify({category, platforms})); }
  catch { /* 浏览器禁用存储时，当前页面仍保留选择。 */ }
}
async function loadSources() {
  sources = await fetch('/api/sources').then(r => r.json());
  const preferences = readSearchPreferences();
  const musicRow = $('#musicSources');
  const audioRow = $('#audioSources');
  musicRow.innerHTML = '';
  audioRow.innerHTML = '';
  for (const [row, title] of [[musicRow, '音乐'], [audioRow, '有声 / 电台']]) {
    const label = document.createElement('span');
    label.className = 'sourcebar-label';
    label.textContent = title;
    row.appendChild(label);
  }
  sources.forEach(src => {
    const chip = document.createElement('label');
    chip.className = 'chip';
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.value = src.id;
    const saved = preferences.platforms?.[src.id];
    checkbox.checked = typeof saved === 'boolean' ? saved : src.default;
    checkbox.addEventListener('change', saveSearchPreferences);
    chip.append(checkbox, src.label);
    (src.group === 'audio' ? audioRow : musicRow).appendChild(chip);
  });
}
function activeSources() {
  const row = document.querySelector('input[name="category"]:checked').value === 'audio' ? '#audioSources' : '#musicSources';
  return [...document.querySelectorAll(`${row} input:checked`)].map(c => c.value);
}

$('#categories').addEventListener('change', () => {
  saveSearchPreferences();
  closeAlbumView();
  searchResults = [];
  const isAudio = document.querySelector('input[name="category"]:checked').value === 'audio';
  $('#musicSources').hidden = isAudio;
  $('#audioSources').hidden = !isAudio;
  $('#searchInput').placeholder = isAudio ? '搜索有声书、节目、播客…' : '搜索歌曲、艺人…';
  $('#titleHeading').textContent = isAudio ? '单集 / 专辑' : '歌曲';
  $('#artistHeading').textContent = isAudio ? '主播 / 作者' : '歌手';
  $('#albumHeading').textContent = isAudio ? '专辑 / 节目集' : '专辑';
  $('#resultsHead').setAttribute('aria-label', isAudio ? '有声搜索结果' : '音乐搜索结果');
  $('#placeholder').querySelector('h2').textContent = isAudio ? '发现一本好书、一档节目' : '从一句歌词开始';
  $('#placeholder').querySelector('p').textContent = isAudio ? '搜索专辑或单集，打开专辑后可选择该专辑的单集批量下载。' : '输入关键词，结果会随搜索逐条浮现。';
  audio.pause(); audio.removeAttribute('src'); audio.load();
  currentToken = null;
  $('#player').dataset.empty = 'true';
  $('#npTitle').textContent = '未在播放';
  $('#npArtist').textContent = isAudio ? '选择一条节目开始' : '选择一首歌开始';
  $('#lyricsToggle').hidden = isAudio;
  setLyricsOpen(false);
  if (searchES) { searchES.close(); searchES = null; }
  tracks.clear(); queue = [];
  updatePlayerControls();
  $('#results').innerHTML = '';
  $('#batchStatus').textContent = '';
  syncBatchSelection();
  $('#resultsHead').hidden = true;
  $('#placeholder').hidden = false;
  $('#searchBtn').disabled = false;
  setStatus(false, '');
});

/* ------------------------------------------------------------------ */
/* search (real-time SSE stream)                                       */
/* ------------------------------------------------------------------ */
$('#searchForm').addEventListener('submit', (e) => { e.preventDefault(); runSearch(); });

function runSearch() {
  const q = $('#searchInput').value.trim();
  if (!q) { toast('请输入搜索关键词'); $('#searchInput').focus(); return; }
  const srcs = activeSources();
  const unit = document.querySelector('input[name="category"]:checked').value === 'audio' ? '条' : '首';
  if (!srcs.length) { toast('请至少勾选一个平台'); return; }
  if (searchES) { searchES.close(); searchES = null; }

  closeAlbumView();
  searchResults = [];
  tracks.clear(); queue = [];
  $('#results').innerHTML = '';
  $('#batchStatus').textContent = '';
  syncBatchSelection();
  $('#placeholder').hidden = true;
  $('#resultsHead').hidden = false;
  $('#searchBtn').disabled = true;

  const pending = new Set(srcs);
  let count = 0;
  let finished = false;
  setStatus(true, '搜索中…');

  const url = `/api/search?q=${encodeURIComponent(q)}&sources=${srcs.join(',')}`;
  const es = new EventSource(url);
  searchES = es;

  es.addEventListener('result', (ev) => {
    if (searchES !== es) return;
    const t = JSON.parse(ev.data);
    searchResults.push(t);
    tracks.set(t.token, t);
    if (t.kind !== 'album') queue.push(t.token);
    addRow(t);
    count++;
    setStatus(true, `已找到 ${count} ${unit}…`);
  });
  es.addEventListener('source_start', () => {});
  es.addEventListener('source_done', (ev) => {
    const d = JSON.parse(ev.data);
    pending.delete(d.source);
  });
  es.addEventListener('source_error', (ev) => {
    const d = JSON.parse(ev.data);
    pending.delete(d.source);
  });
  es.addEventListener('done', () => {
    finished = true;
    es.close(); searchES = null;
    $('#searchBtn').disabled = false;
    if (count === 0) {
      $('#resultsHead').hidden = true;
      $('#placeholder').hidden = false;
      $('#placeholder').querySelector('h2').textContent = '没有找到结果';
      $('#placeholder').querySelector('p').textContent = '换个关键词，或在当前分类中启用更多平台。';
      setStatus(false, '搜索完成，没有找到结果');
    } else {
      setStatus(false, `共 ${count} ${unit}`);
    }
  });
  es.onerror = () => {
    if (finished) return;
    es.close(); searchES = null;
    $('#searchBtn').disabled = false;
    setStatus(false, count ? `共 ${count} ${unit}` : '');
    if (count === 0) toast('搜索连接中断，请重试');
  };
}

function setStatus(busy, text) {
  const el = $('#searchStatus');
  el.innerHTML = (busy ? '<span class="spin" aria-hidden="true"></span>' : '') + (text || '');
}

/* batch downloads */
let batchRunning = false;
function syncBatchSelection() {
  const isAudio = document.querySelector('input[name="category"]:checked').value === 'audio' && !!activeAlbumToken;
  const boxes = [...document.querySelectorAll('.episode-select')];
  const count = boxes.filter(box => box.checked).length;
  $('#batchBar').hidden = !isAudio;
  $('#selectionHeading').hidden = !isAudio;
  $('#selectAllEpisodes').disabled = !boxes.length;
  $('#selectAllEpisodes').checked = boxes.length > 0 && count === boxes.length;
  $('#selectAllEpisodes').indeterminate = count > 0 && count < boxes.length;
  $('#rangeStart').max = $('#rangeEnd').max = boxes.length;
  $('#selectRange').disabled = !isAudio || !boxes.length;
  $('#downloadSelected').disabled = batchRunning || !isAudio || count === 0;
  $('#downloadSelected').textContent = `下载所选 ZIP（${count}）`;
}
$('#rangeForm').addEventListener('submit', event => {
  event.preventDefault();
  const boxes = [...document.querySelectorAll('.episode-select')];
  const start = Number($('#rangeStart').value), end = Number($('#rangeEnd').value);
  if (!activeAlbumToken || !Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start || end > boxes.length) {
    $('#rangeStatus').textContent = `请输入 1 至 ${boxes.length} 之间的序号，结束序号不能小于起始序号。`;
    return;
  }
  boxes.forEach((box, index) => { box.checked = index >= start - 1 && index < end; });
  syncBatchSelection();
  $('#rangeStatus').textContent = `已选择第 ${start} 至 ${end} 项，共 ${end - start + 1} 集。`;
});
$('#selectAllEpisodes').addEventListener('change', (event) => {
  document.querySelectorAll('.episode-select').forEach(box => { box.checked = event.target.checked; });
  syncBatchSelection();
});
$('#results').addEventListener('change', syncBatchSelection);
$('#batchForm').addEventListener('submit', (event) => {
  const count = document.querySelectorAll('.episode-select:checked').length;
  if (batchRunning || !activeAlbumToken || document.querySelector('input[name="category"]:checked').value !== 'audio' || count < 1) {
    event.preventDefault();
    return;
  }
  beginBatch(count, '#batchId');
});
$('#retryForm').addEventListener('submit', event => {
  const count = Number($('#retryFailed').dataset.count);
  if (batchRunning || !$('#retryOf').value || !count) { event.preventDefault(); return; }
  beginBatch(count, '#retryBatchId');
});
function beginBatch(count, idField) {
  const id = [...crypto.getRandomValues(new Uint8Array(16))].map(v => v.toString(16).padStart(2, '0')).join('');
  $(idField).value = id;
  $('#retryForm').hidden = true;
  batchRunning = true;
  syncBatchSelection();
  $('#batchPanel').hidden = false;
  $('#batchProgress').max = count;
  $('#batchProgress').value = 0;
  $('#batchDetails').textContent = '等待浏览器启动 ZIP 下载…';
  watchBatchProgress(id);
  $('#batchStatus').textContent = `已请求打包 ${count} 集，请在浏览器下载列表确认进度。`;
}

function watchBatchProgress(id) {
  let missing = 0, failures = 0;
  const finish = message => {
    $('#batchDetails').textContent = message;
    $('#batchAnnouncement').textContent = message;
    batchRunning = false;
    syncBatchSelection();
  };
  const poll = async () => {
    try {
      const response = await fetch(`/api/download-batch/${id}/progress`, {cache: 'no-store'});
      if (response.status === 404) {
        if (++missing >= 30) { finish('未发现下载任务，请检查浏览器是否阻止下载，或结果是否已过期。'); return; }
      } else {
        if (!response.ok) throw new Error('progress');
        const state = await response.json();
        failures = 0;
        const previous = Number($('#batchProgress').value);
        $('#batchProgress').value = state.processed;
        if (previous !== state.processed) $('#batchAnnouncement').textContent = `已处理 ${state.processed}/${state.total} 集，失败 ${state.failed} 集`;
        const summary = `已处理 ${state.processed}/${state.total} 集，失败 ${state.failed} 集，已读取 ${(state.received / 1048576).toFixed(1)} MB`;
        if (state.state === 'done') {
          finish(`${summary}。ZIP 已生成，请在浏览器确认下载完成。${state.failed ? '可重试失败单集；原 ZIP 中的不完整文件请按失败清单处理。' : ''}`);
          $('#retryOf').value = id;
          $('#retryFailed').dataset.count = state.failed;
          $('#retryFailed').textContent = `重试失败单集（${state.failed}）`;
          $('#retryForm').hidden = !state.failed;
          return;
        }
        if (state.state === 'cancelled' || state.state === 'error') { finish(`${summary}。下载连接已中断，请在浏览器检查并重试。`); return; }
        $('#batchDetails').textContent = `${summary}。正在处理：${state.current || '准备中'}`;
      }
    } catch {
      if (++failures >= 5) { finish('进度查询失败；下载可能仍在继续，请查看浏览器下载列表。'); return; }
    }
    setTimeout(poll, 1000);
  };
  setTimeout(poll, 500);
}
/* end batch downloads */

function closeAlbumView() {
  albumRequest?.abort();
  activeAlbumToken = null;
  $('#albumView').hidden = true;
  if (location.hash) history.replaceState(null, '', location.pathname + location.search);
}

async function openAlbum(token, refresh = false) {
  if (searchES) { searchES.close(); searchES = null; }
  albumRequest?.abort();
  const controller = albumRequest = new AbortController();
  activeAlbumToken = token;
  $('#rangeStart').value = $('#rangeEnd').value = 1;
  $('#rangeStatus').textContent = '';
  $('#albumView').hidden = false;
  $('#albumTitle').textContent = '正在读取专辑目录…';
  $('#albumTitle').focus();
  $('#albumNote').textContent = '正在读取所有目录页；播放或下载时才解析音频。';
  $('#refreshAlbum').disabled = true;
  $('#results').innerHTML = '';
  $('#resultsHead').hidden = true;
  $('#placeholder').hidden = true;
  $('#searchBtn').disabled = false;
  $('#titleHeading').textContent = '单集 / 节目';
  queue = [];
  updatePlayerControls();
  syncBatchSelection();
  setStatus(false, '');
  try {
    const response = await fetch(`/api/album/${encodeURIComponent(token)}${refresh ? '?refresh=1' : ''}`, {signal: controller.signal});
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || '专辑读取失败');
    if (activeAlbumToken !== token || controller !== albumRequest) return;
    $('#albumTitle').textContent = data.album.song_name;
    $('#albumNote').textContent = `${data.album.source_label} · ${data.album.singers} · ${data.tracks.length} 集。${data.note}`;
    for (const track of data.tracks) {
      tracks.set(track.token, track); queue.push(track.token); addRow(track);
    }
    $('#rangeEnd').value = data.tracks.length || 1;
    $('#resultsHead').hidden = !data.tracks.length;
    $('#resultsHead').setAttribute('aria-label', `${data.album.song_name}单集目录`);
  } catch (error) {
    if (error.name !== 'AbortError') {
      $('#albumTitle').textContent = '专辑目录未能加载';
      $('#albumNote').textContent = error.message;
    }
  } finally {
    if (activeAlbumToken === token && controller === albumRequest) $('#refreshAlbum').disabled = false;
  }
}
$('#refreshAlbum').onclick = () => activeAlbumToken && openAlbum(activeAlbumToken, true);
window.addEventListener('hashchange', () => {
  const match = location.hash.match(/^#album\/([a-f0-9]{16})$/);
  if (match) { openAlbum(match[1]); return; }
  if (!activeAlbumToken) return;
  closeAlbumView();
  $('#results').innerHTML = '';
  queue = [];
  for (const track of searchResults) {
    if (track.kind !== 'album') queue.push(track.token);
    addRow(track);
  }
  $('#titleHeading').textContent = '单集 / 专辑';
  $('#resultsHead').setAttribute('aria-label', '有声搜索结果');
  $('#resultsHead').hidden = !searchResults.length;
  $('#placeholder').hidden = !!searchResults.length;
  syncBatchSelection();
  $('#mainContent').focus();
});

/* ------------------------------------------------------------------ */
/* result rows                                                         */
/* ------------------------------------------------------------------ */
function addRow(t) {
  const isAlbum = t.kind === 'album';
  const li = document.createElement('tr');
  li.className = 'row';
  li.dataset.token = t.token;
  const cover = t.cover_url
    ? `<img src="/api/cover/${t.token}" alt="" loading="lazy" onerror="this.style.display='none';this.nextElementSibling.style.display='grid'"><span class="ph" style="display:none">♪</span>`
    : `<span class="ph">♪</span>`;
  li.innerHTML = `
    ${activeAlbumToken && !isAlbum ? `<td><input class="episode-select" type="checkbox" form="batchForm" name="tokens" value="${esc(t.token)}" aria-label="选择 ${esc(t.song_name)}"></td>` : ''}
    <td><div class="r-cover" aria-hidden="true">
      ${cover}
      <span class="eq"><i></i><i></i><i></i></span>
    </div></td>
    <td class="r-title">
      <div class="name">${isAlbum ? `<a class="album-link" href="#album/${encodeURIComponent(t.token)}">${esc(t.song_name)}（专辑）</a>` : esc(t.song_name)}</div>
    </td>
    <td class="r-artist">${esc(t.singers) || '—'}</td>
    <td class="r-album">${t.album_token && !activeAlbumToken ? `<a class="album-link" href="#album/${encodeURIComponent(t.album_token)}">${esc(t.album) || '查看专辑'}</a>` : esc(t.album) || '—'}</td>
    <td class="r-dur">${esc(t.duration) || '—'}</td>
    <td class="r-size ${t.lossless ? 'lossless' : ''}">${esc(t.file_size) || '—'}</td>
    <td class="r-src"><span class="tag">${esc(t.source_label || t.source)}</span></td>
    <td><div class="r-act">
      ${isAlbum ? `<a class="album-link" href="#album/${encodeURIComponent(t.token)}" aria-label="查看 ${esc(t.song_name)} 的单集">查看单集</a>` : `<button class="a-play" title="播放" aria-label="播放 ${esc(t.song_name)}">${ICON_PLAY}</button>
      <a class="a-dl" href="/api/download/${encodeURIComponent(t.token)}" download title="下载" aria-label="下载 ${esc(t.song_name)}">${ICON_DL}</a>
      `}
    </div></td>`;
  if (!isAlbum) {
    li.querySelector('.a-play').onclick = (e) => { e.stopPropagation(); play(t.token); };
    li.querySelector('.a-dl').onclick = (e) => e.stopPropagation();
    li.querySelector('.a-dl').ondblclick = (e) => e.stopPropagation();
    li.ondblclick = (event) => { if (!event.target.closest('a,button,input')) play(t.token); };
  }
  const selection = li.querySelector('.episode-select');
  if (selection) {
    selection.onclick = (e) => e.stopPropagation();
    selection.ondblclick = (e) => e.stopPropagation();
  }
  $('#results').appendChild(li);
  syncBatchSelection();
  updatePlayerControls();
}

const ICON_PLAY = `<svg viewBox="0 0 24 24" width="16" height="16"><path d="M8 5v14l11-7z" fill="currentColor"/></svg>`;
const ICON_DL = `<svg viewBox="0 0 24 24" width="16" height="16"><path d="M12 3v10m0 0l-4-4m4 4l4-4M5 19h14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const esc = (s) => (s || '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

/* ------------------------------------------------------------------ */
/* playback + Web Audio visualizer                                     */
/* ------------------------------------------------------------------ */
let audioCtx = null, analyser = null, srcNode = null, vizData = null, vizRAF = null;

function ensureAudioGraph() {
  if (audioCtx) return;
  const AC = window.AudioContext || window.webkitAudioContext;
  audioCtx = new AC();
  srcNode = audioCtx.createMediaElementSource(audio);
  analyser = audioCtx.createAnalyser();
  analyser.fftSize = 128;
  analyser.smoothingTimeConstant = 0.8;
  srcNode.connect(analyser);
  analyser.connect(audioCtx.destination);
  vizData = new Uint8Array(analyser.frequencyBinCount);
  drawViz();
}

function play(token) {
  const t = tracks.get(token);
  if (!t) return;
  currentToken = token;
  ensureAudioGraph();
  if (audioCtx.state === 'suspended') audioCtx.resume();

  audio.src = `/api/stream/${token}`;
  $('#seekTrack').disabled = true;
  audio.play().catch(() => toast('无法播放该曲目'));

  // now-playing meta
  $('#player').dataset.empty = 'false';
  $('#npTitle').textContent = t.song_name;
  $('#npArtist').textContent = t.singers;
  updatePlayerControls();
  const cv = $('#npCover');
  cv.innerHTML = `<div class="np-cover-fallback">♪</div>`;
  if (t.cover_url) {
    const img = new Image();
    img.onload = () => { cv.innerHTML = ''; cv.appendChild(img); };
    img.src = `/api/cover/${token}`;
  }

  document.querySelectorAll('.row.playing').forEach(r => r.classList.remove('playing'));
  const row = document.querySelector(`.row[data-token="${token}"]`);
  if (row) row.classList.add('playing');

  loadLyrics(token);
}

function step(dir) {
  if (!currentToken) return;
  const i = queue.indexOf(currentToken);
  const next = queue[i + dir];
  if (next) play(next);
}

$('#playBtn').onclick = () => {
  if (!currentToken) { if (queue.length) play(queue[0]); return; }
  if (audio.paused) { if (audioCtx?.state === 'suspended') audioCtx.resume(); audio.play(); }
  else audio.pause();
};
$('#prevBtn').onclick = () => step(-1);
$('#nextBtn').onclick = () => step(1);
audio.addEventListener('ended', () => step(1));
audio.addEventListener('play', () => syncPlayIcon(true));
audio.addEventListener('pause', () => syncPlayIcon(false));

function syncPlayIcon(playing) {
  $('#playBtn').setAttribute('aria-label', playing ? '暂停' : '播放');
  $('.ic-play').style.display = playing ? 'none' : 'block';
  $('.ic-pause').style.display = playing ? 'block' : 'none';
}

/* time + seek */
function updatePlayerControls() {
  const index = queue.indexOf(currentToken);
  $('#playBtn').disabled = !currentToken && !queue.length;
  $('#prevBtn').disabled = index <= 0;
  $('#nextBtn').disabled = index < 0 || index >= queue.length - 1;
  $('#lyricsToggle').disabled = !currentToken;
}
audio.addEventListener('loadedmetadata', () => {
  $('#durTime').textContent = fmt(audio.duration);
  $('#seekTrack').max = Number.isFinite(audio.duration) ? audio.duration : 0;
  $('#seekTrack').disabled = !Number.isFinite(audio.duration) || audio.duration <= 0;
});
audio.addEventListener('emptied', () => {
  $('#seekTrack').value = 0; $('#seekTrack').disabled = true;
  $('#seekTrack').setAttribute('aria-valuetext', '0:00');
  $('#curTime').textContent = $('#durTime').textContent = '0:00';
});
audio.addEventListener('timeupdate', () => {
  const d = audio.duration || 0, c = audio.currentTime || 0;
  $('#curTime').textContent = fmt(c);
  $('#seekTrack').value = c;
  $('#seekTrack').setAttribute('aria-valuetext', `${fmt(c)}，共 ${fmt(d)}`);
  syncLyric(c);
});
function fmt(s) { if (!isFinite(s)) return '0:00'; s = Math.floor(s); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; }

$('#seekTrack').addEventListener('input', (event) => {
  if (Number.isFinite(audio.duration)) audio.currentTime = Number(event.target.value);
});
audio.volume = 0.75;
$('#volTrack').addEventListener('input', (event) => {
  audio.volume = Number(event.target.value) / 100;
  event.target.setAttribute('aria-valuetext', `${event.target.value}%`);
});

/* visualizer */
function drawViz() {
  const canvas = $('#viz'), ctx = canvas.getContext('2d');
  const dpr = window.devicePixelRatio || 1;
  const W = canvas.width = 220 * dpr, H = canvas.height = 44 * dpr;
  const render = () => {
    vizRAF = requestAnimationFrame(render);
    ctx.clearRect(0, 0, W, H);
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const bars = 40;
    let data;
    if (analyser && !audio.paused) { analyser.getByteFrequencyData(vizData); data = vizData; }
    const grad = ctx.createLinearGradient(0, 0, W, 0);
    grad.addColorStop(0, '#FFB46B'); grad.addColorStop(1, '#FF6B9D');
    ctx.fillStyle = grad;
    const gap = 2 * dpr, bw = (W - gap * (bars - 1)) / bars;
    for (let i = 0; i < bars; i++) {
      let v;
      if (data) { v = (data[Math.floor(i * data.length / bars)] / 255); }
      else { v = 0.06 + 0.04 * Math.abs(Math.sin(Date.now() / 600 + i)); }
      const bh = Math.max(2 * dpr, v * H);
      const x = i * (bw + gap), y = (H - bh) / 2;
      const r = Math.min(bw / 2, 2 * dpr);
      roundRect(ctx, x, y, bw, bh, r); ctx.fill();
    }
  };
  render();
}
function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

/* ------------------------------------------------------------------ */
/* lyrics (synced LRC)                                                 */
/* ------------------------------------------------------------------ */
let lyricLines = [];   // {t, text}
let lyricActive = -1;

async function loadLyrics(token) {
  lyricLines = []; lyricActive = -1;
  const scroll = $('#lyricsScroll');
  scroll.innerHTML = '<div class="empty">加载歌词…</div>';
  try {
    const { lyric } = await fetch(`/api/lyric/${token}`).then(r => r.json());
    if (token !== currentToken) return;
    lyricLines = parseLRC(lyric);
    if (!lyricLines.length) { scroll.innerHTML = '<div class="empty">暂无歌词</div>'; return; }
    scroll.innerHTML = '';
    lyricLines.forEach((l, i) => {
      const d = document.createElement('button');
      d.type = 'button';
      d.setAttribute('aria-label', `跳到 ${fmt(l.t)}：${l.text}`);
      d.className = 'lr'; d.dataset.i = i; d.textContent = l.text;
      d.onclick = () => { if (audio.duration) audio.currentTime = l.t; };
      scroll.appendChild(d);
    });
  } catch { scroll.innerHTML = '<div class="empty">暂无歌词</div>'; }
}
function parseLRC(text) {
  if (!text) return [];
  const out = [];
  for (const line of text.split('\n')) {
    const times = [...line.matchAll(/\[(\d{1,2}):(\d{2})(?:[.:](\d{1,3}))?\]/g)];
    const content = line.replace(/\[[^\]]*\]/g, '').trim();
    if (!content) continue;
    for (const m of times) {
      const t = (+m[1]) * 60 + (+m[2]) + (m[3] ? (+('0.' + m[3])) : 0);
      out.push({ t, text: content });
    }
  }
  return out.sort((a, b) => a.t - b.t);
}
function syncLyric(c) {
  if (!lyricLines.length) return;
  let idx = -1;
  for (let i = 0; i < lyricLines.length; i++) { if (lyricLines[i].t <= c + 0.2) idx = i; else break; }
  if (idx === lyricActive) return;
  lyricActive = idx;
  const scroll = $('#lyricsScroll');
  scroll.querySelectorAll('.lr.active').forEach(e => e.classList.remove('active'));
  const el = scroll.querySelector(`.lr[data-i="${idx}"]`);
  if (el) {
    el.classList.add('active');
    if ($('#lyricsPanel').classList.contains('open')) {
      const top = el.offsetTop - scroll.clientHeight / 2 + el.clientHeight / 2;
      if (!scroll.contains(document.activeElement)) scroll.scrollTo({ top, behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
    }
  }
}
function setLyricsOpen(open, returnFocus = false) {
  const p = $('#lyricsPanel');
  p.hidden = !open;
  p.classList.toggle('open', open);
  $('#lyricsToggle').classList.toggle('on', open);
  $('#lyricsToggle').setAttribute('aria-expanded', String(open));
  $('#lyricsToggle').setAttribute('aria-label', open ? '隐藏歌词' : '显示歌词');
  if (open) $('#lyricsClose').focus();
  else if (returnFocus) $('#lyricsToggle').focus();
}
$('#lyricsToggle').onclick = () => setLyricsOpen($('#lyricsPanel').hidden);
$('#lyricsClose').onclick = () => setLyricsOpen(false, true);
$('#lyricsPanel').addEventListener('keydown', (event) => {
  if (event.key === 'Escape') { event.preventDefault(); setLyricsOpen(false, true); }
});

/* ------------------------------------------------------------------ */
/* misc                                                                */
/* ------------------------------------------------------------------ */
let toastTimer = null;
function toast(msg) {
  const el = $('#toast'); el.textContent = msg; el.classList.add('show');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => el.classList.remove('show'), 2600);
}
document.addEventListener('keydown', (e) => {
  if (e.target.closest('input,button,a,select,textarea,[contenteditable="true"]') || e.isComposing) return;
  if (e.code === 'Space') { e.preventDefault(); $('#playBtn').click(); }
  if (e.code === 'ArrowRight' && e.altKey) step(1);
  if (e.code === 'ArrowLeft' && e.altKey) step(-1);
});

updatePlayerControls();
loadSources().then(() => {
  const match = location.hash.match(/^#album\/([a-f0-9]{16})$/);
  const category = match ? 'audio' : readSearchPreferences().category;
  if (category === 'audio' || category === 'music') {
    document.querySelector(`input[name="category"][value="${category}"]`).checked = true;
    $('#categories').dispatchEvent(new Event('change'));
  }
  if (match) {
    history.replaceState(null, '', `#album/${match[1]}`);
    openAlbum(match[1]);
  }
}).catch(() => toast('平台列表加载失败，请刷新页面重试'));
