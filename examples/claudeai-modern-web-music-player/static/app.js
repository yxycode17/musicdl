'use strict';

/* ------------------------------------------------------------------ */
/* state + refs                                                        */
/* ------------------------------------------------------------------ */
const $ = (s) => document.querySelector(s);
const audio = $('#audio');
const tracks = new Map();          // token -> payload
let queue = [];                    // 仅收录用户播放过的曲目，按首次点击顺序排列。
let currentToken = null;
let playbackRequest = null;
let playbackGeneration = 0;
let searchES = null;
let sources = [];
let activeAlbumToken = null;
let searchResults = [];
let albumRequest = null;
let searchScroll = 0;
let searchRequest = null;

/* search snapshot */
function restoreSearchResults() {
  $('#results').innerHTML = '';
  for (const track of searchResults) {
    tracks.set(track.token, track);
    addRow(track);
  }
  const isAudio = document.querySelector('input[name="category"]:checked').value === 'audio';
  $('#titleHeading').textContent = isAudio ? '单集 / 专辑' : '歌曲';
  $('#resultsHead').setAttribute('aria-label', isAudio ? '有声搜索结果' : '音乐搜索结果');
  $('#resultsHead').hidden = !searchResults.length;
  $('#placeholder').hidden = !!searchResults.length;
  syncBatchSelection();
  syncLoadMore();
  updatePlayerControls();
  setStatus(false, searchResults.length ? `共 ${searchResults.length} ${isAudio ? '条' : '首'}` : '');
  $('#mainContent').focus({preventScroll: true});
  $('#mainContent').scrollTop = searchScroll;
}
/* end search snapshot */

/* ------------------------------------------------------------------ */
/* sources / chips                                                     */
/* ------------------------------------------------------------------ */
async function loadSources() {
  sources = await fetch('/api/sources').then(r => r.json());
  const musicRow = $('#musicSources');
  const audioRow = $('#audioSources');
  musicRow.innerHTML = '';
  audioRow.innerHTML = '';
  for (const [row, title] of [[musicRow, '音乐'], [audioRow, '有声']]) {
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
    checkbox.checked = src.default;
    chip.append(checkbox, src.label);
    (src.group === 'audio' ? audioRow : musicRow).appendChild(chip);
  });
}
function activeSources() {
  const row = document.querySelector('input[name="category"]:checked').value === 'audio' ? '#audioSources' : '#musicSources';
  return [...document.querySelectorAll(`${row} input:checked`)].map(c => c.value);
}

$('#categories').addEventListener('change', () => {
  closeAlbumView();
  searchResults = [];
  searchRequest = null;
  searchScroll = 0;
  const isAudio = document.querySelector('input[name="category"]:checked').value === 'audio';
  $('#musicSources').hidden = isAudio;
  $('#audioSources').hidden = !isAudio;
  $('#searchInput').placeholder = isAudio ? '搜索有声书、节目、播客…' : '搜索歌曲、艺人…';
  $('#titleHeading').textContent = isAudio ? '单集 / 专辑' : '歌曲';
  $('#artistHeading').textContent = isAudio ? '主播 / 作者' : '歌手';
  $('#albumHeading').textContent = isAudio ? '专辑 / 节目集' : '专辑';
  $('#resultsHead').setAttribute('aria-label', isAudio ? '有声搜索结果' : '音乐搜索结果');
  $('#placeholder').querySelector('h2').textContent = isAudio ? '搜索有声' : '搜索音乐';
  $('#placeholder').querySelector('p').textContent = isAudio ? '输入专辑名或节目名。进入专辑可批量下载。' : '输入歌曲名或歌手名。';
  setLyricsOpen(false);
  if (searchES) { searchES.close(); searchES = null; }
  updatePlayerControls();
  $('#results').innerHTML = '';
  $('#batchStatus').textContent = '';
  syncBatchSelection();
  $('#resultsHead').hidden = true;
  $('#placeholder').hidden = false;
  $('#searchBtn').disabled = false;
  setStatus(false, '');
  syncLoadMore();
});

/* ------------------------------------------------------------------ */
/* search (real-time SSE stream)                                       */
/* ------------------------------------------------------------------ */
$('#searchForm').addEventListener('submit', (e) => { e.preventDefault(); runSearch(); });

function syncLoadMore() {
  const available = searchResults.length && searchRequest?.hasMore && searchRequest.sources.some(source => source !== 'ITunesMusicClient') && searchRequest.page < 1000;
  $('#loadMoreArea').hidden = !!activeAlbumToken || !available;
  $('#loadMore').disabled = !!searchES;
  $('#loadMore').textContent = searchES ? '正在加载…' : '加载更多';
}
$('#loadMore').addEventListener('click', () => runSearch(true));
function runSearch(more = false) {
  if (more && (!searchRequest || searchES)) return;
  const q = more ? searchRequest.keyword : $('#searchInput').value.trim();
  if (!q) { toast('请输入搜索关键词'); $('#searchInput').focus(); return; }
  const srcs = more ? searchRequest.sources : activeSources();
  const unit = document.querySelector('input[name="category"]:checked').value === 'audio' ? '条' : '首';
  if (!srcs.length) { toast('请至少勾选一个平台'); return; }
  if (searchES) { searchES.close(); searchES = null; }
  const page = more ? searchRequest.page + 1 : 1;
  closeAlbumView();
  if (!more) {
    searchResults = [];
    searchScroll = 0;
    searchRequest = {keyword: q, sources: srcs, page: 0, hasMore: true};
    $('#results').innerHTML = '';
    $('#batchStatus').textContent = '';
  }
  syncBatchSelection();
  $('#placeholder').hidden = true;
  $('#resultsHead').hidden = !searchResults.length;
  $('#searchBtn').disabled = true;
  $('#searchAnnouncement').textContent = '';
  let added = 0;
  const key = track => `${track.source}:${track.kind}:${track.identifier || track.token}`;
  const seen = new Set(searchResults.map(key));
  const es = new EventSource(`/api/search?q=${encodeURIComponent(q)}&sources=${srcs.join(',')}&page=${page}`);
  searchES = es;
  syncLoadMore();
  setStatus(true, more ? '正在加载下一页…' : '搜索中…');
  es.addEventListener('result', ev => {
    if (searchES !== es) return;
    const track = JSON.parse(ev.data);
    if (seen.has(key(track))) return;
    seen.add(key(track));
    searchResults.push(track);
    tracks.set(track.token, track);
    addRow(track);
    added++;
    syncLoadMore();
    $('#resultsHead').hidden = false;
    setStatus(true, `已找到 ${searchResults.length} ${unit}…`);
  });
  es.addEventListener('done', () => {
    if (searchES !== es) return;
    es.close(); searchES = null;
    searchRequest.page = page;
    searchRequest.hasMore = added > 0;
    $('#searchBtn').disabled = false;
    $('#resultsHead').hidden = !searchResults.length;
    $('#placeholder').hidden = !!searchResults.length;
    if (!searchResults.length) {
      $('#placeholder').querySelector('h2').textContent = '没有找到可用结果';
      $('#placeholder').querySelector('p').textContent = '请更换关键词或平台后重新搜索。';
    }
    const summary = more ? (added ? `加载完成，新增 ${added} ${unit}，共 ${searchResults.length} ${unit}` : `没有更多可用结果，共 ${searchResults.length} ${unit}`) : `搜索完成，共 ${searchResults.length} ${unit}`;
    setStatus(false, summary, true);
    $('#loadMoreNote').textContent = added ? `已查询第 ${page} 页，可继续加载更多。` : `第 ${page} 页没有新增可用结果。`;
    syncLoadMore();
  });
  es.onerror = () => {
    if (searchES !== es) return;
    es.close(); searchES = null;
    $('#searchBtn').disabled = false;
    setStatus(false, '搜索连接中断，已保留收到的结果，可点击加载更多重试本页。', true);
    syncLoadMore();
  };
}
function setStatus(busy, text, announce = false) {
  $('#searchStatus').hidden = !text;
  $('#searchStatus').innerHTML = (busy ? '<span class="spin" aria-hidden="true"></span>' : '') + (text || '');
  if (announce) $('#searchAnnouncement').textContent = text;
}

/* batch downloads */
let batchRunning = false;
let currentBatchId = null;
$('#cancelBatch').addEventListener('click', async () => {
  if (!batchRunning || !currentBatchId) return;
  const id = currentBatchId;
  $('#cancelBatch').disabled = true;
  try {
    const response = await fetch(`/api/download-batch/${id}/cancel`, {
      method: 'POST', headers: {'Content-Type': 'application/json'}, body: '{}',
    });
    if (!response.ok) throw Error('取消请求失败，请重试');
    if (currentBatchId === id && batchRunning) {
      $('#batchDetails').textContent = '正在取消，等待当前请求结束…';
      $('#batchAnnouncement').textContent = '已请求取消打包';
    }
  } catch (error) {
    if (currentBatchId === id && batchRunning) {
      $('#cancelBatch').disabled = false;
      $('#batchAnnouncement').textContent = error.message;
    }
  }
});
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
  currentBatchId = id;
  $('#cancelBatch').disabled = true;
  try { sessionStorage.setItem('musicdl.batchId', id); } catch { /* 当前页面仍可显示进度。 */ }
  $('#retryForm').hidden = true;
  batchRunning = true;
  syncBatchSelection();
  $('#batchPanel').hidden = false;
  $('#batchProgress').max = count;
  $('#batchProgress').value = 0;
  $('#batchDetails').textContent = '等待下载开始…';
  watchBatchProgress(id);
  $('#batchStatus').textContent = `已请求打包 ${count} 集，请在浏览器下载列表确认进度。`;
}

function restoreBatchProgress() {
  let id;
  try { id = sessionStorage.getItem('musicdl.batchId'); } catch { return; }
  if (!/^[a-f0-9]{32}$/.test(id || '')) return;
  currentBatchId = id;
  $('#cancelBatch').disabled = true;
  batchRunning = true;
  $('#batchPanel').hidden = false;
  $('#batchDetails').textContent = '正在恢复打包进度…';
  syncBatchSelection();
  watchBatchProgress(id);
}

function watchBatchProgress(id) {
  let missing = 0, failures = 0;
  const finish = message => {
    $('#batchDetails').textContent = message;
    $('#batchAnnouncement').textContent = message;
    batchRunning = false;
    $('#cancelBatch').disabled = true;
    syncBatchSelection();
  };
  const poll = async () => {
    if (currentBatchId !== id) return;
    try {
      const response = await fetch(`/api/download-batch/${id}/progress`, {cache: 'no-store'});
      if (currentBatchId !== id) return;
      if (response.status === 404) {
        if (++missing >= 30) {
          try { sessionStorage.removeItem('musicdl.batchId'); } catch {}
          finish('未找到任务，请检查下载是否被阻止或已过期。'); return;
        }
      } else {
        if (!response.ok) throw new Error('progress');
        const state = await response.json();
        if (currentBatchId !== id) return;
        failures = 0;
        $('#batchProgress').max = state.total;
        $('#batchProgress').value = state.processed;
        const summary = `已处理 ${state.processed}/${state.total} 集，失败 ${state.failed} 集，已读取 ${(state.received / 1048576).toFixed(1)} MB`;
        if (state.state === 'done') {
          finish(`${summary}。ZIP 已生成，请在浏览器确认下载完成。${state.failed ? '可重试失败项；请按包内清单移除不完整文件。' : ''}`);
          $('#retryOf').value = id;
          $('#retryFailed').dataset.count = state.failed;
          $('#retryFailed').textContent = `重试失败单集（${state.failed}）`;
          $('#retryForm').hidden = !state.failed;
          return;
        }
        if (state.state === 'cancelled') { finish(`${summary}。打包已取消，ZIP 可能不完整，详见包内说明。`); return; }
        if (state.state === 'error') { finish(`${summary}。下载连接已中断，请在浏览器检查并重试。`); return; }
        $('#cancelBatch').disabled = state.state !== 'running';
        if (state.state === 'cancelling') { $('#batchDetails').textContent = `${summary}。正在取消，等待当前网络请求结束…`; }
        else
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
  if (!activeAlbumToken) {
    searchScroll = $('#mainContent').scrollTop;
  }
  if (searchES) { searchES.close(); searchES = null; }
  albumRequest?.abort();
  const controller = albumRequest = new AbortController();
  activeAlbumToken = token;
  syncLoadMore();
  $('#rangeStart').value = $('#rangeEnd').value = 1;
  $('#rangeStatus').textContent = '';
  $('#albumView').hidden = false;
  $('#albumTitle').textContent = '正在读取专辑目录…';
  $('#albumTitle').focus();
  $('#albumNote').textContent = '正在加载单集…';
  $('#refreshAlbum').disabled = true;
  $('#results').innerHTML = '';
  $('#resultsHead').hidden = true;
  $('#placeholder').hidden = true;
  $('#searchBtn').disabled = false;
  $('#titleHeading').textContent = '单集 / 节目';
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
      tracks.set(track.token, track); addRow(track);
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
  restoreSearchResults();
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
  if (!t || t.kind === 'album') return;
  const existing = queue.findIndex(id => id === token || (t.identifier && tracks.get(id)?.identifier === t.identifier && tracks.get(id)?.source === t.source));
  if (existing < 0) queue.push(token);
  else queue[existing] = token;
  currentToken = token;
  const generation = ++playbackGeneration;
  playbackRequest?.abort();
  playbackRequest = null;
  audio.pause();
  audio.removeAttribute('src');
  audio.load();
  ensureAudioGraph();
  if (audioCtx.state === 'suspended') audioCtx.resume();

  $('#seekTrack').disabled = true;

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

  const start = () => {
    if (generation !== playbackGeneration) return;
    setPlaybackStatus('正在缓冲…');
    audio.src = `/api/stream/${token}`;
    audio.play().catch(error => {
      if (generation === playbackGeneration && error.name !== 'AbortError') setPlaybackStatus('播放失败，请重试');
    });
    loadLyrics(token);
  };
  if (!t.needs_resolution) { start(); return; }
  const controller = new AbortController();
  playbackRequest = controller;
  setPlaybackStatus('正在解析…');
  syncPlayIcon(true);
  fetch(`/api/prepare/${token}`, {method: 'POST', signal: controller.signal})
    .then(async response => {
      const result = await response.json();
      if (!response.ok) throw Error(result.error || '解析失败，请重试');
      if (generation !== playbackGeneration) return;
      playbackRequest = null;
      t.needs_resolution = false;
      start();
    }).catch(error => {
      if (generation !== playbackGeneration || error.name === 'AbortError') return;
      playbackRequest = null;
      syncPlayIcon(false);
      setPlaybackStatus(error.message);
    });
}

function setPlaybackStatus(text) {
  if ($('#playbackStatus').textContent !== text) $('#playbackStatus').textContent = text;
}

function step(dir) {
  if (!currentToken) return;
  const i = queue.indexOf(currentToken);
  if (i < 0 || !queue.length) return;
  const next = queue[$('#playMode').value === 'all' ? (i + dir + queue.length) % queue.length : i + dir];
  if (next) play(next);
}

$('#playBtn').onclick = () => {
  if (playbackRequest) {
    playbackRequest.abort(); playbackRequest = null; playbackGeneration++;
    syncPlayIcon(false); setPlaybackStatus('已取消解析'); return;
  }
  if (!currentToken) { if (queue.length) play(queue[0]); return; }
  if (!audio.getAttribute('src') || audio.error) { play(currentToken); return; }
  if (audio.paused) { if (audioCtx?.state === 'suspended') audioCtx.resume(); audio.play(); }
  else audio.pause();
};
$('#prevBtn').onclick = () => step(-1);
$('#nextBtn').onclick = () => step(1);
$('#playMode').addEventListener('change', updatePlayerControls);
audio.addEventListener('ended', () => {
  syncPlayIcon(false);
  setPlaybackStatus('播放结束');
  if ($('#playMode').value === 'one' && currentToken) play(currentToken);
  else step(1);
});
audio.addEventListener('play', () => syncPlayIcon(true));
audio.addEventListener('playing', () => { if (!audio.paused) setPlaybackStatus('正在播放'); });
audio.addEventListener('waiting', () => { if (!audio.paused && !playbackRequest) setPlaybackStatus('正在缓冲…'); });
audio.addEventListener('pause', () => {
  if (!playbackRequest && audio.paused) syncPlayIcon(false);
  if (!playbackRequest && audio.paused && !audio.ended && audio.readyState >= 2) setPlaybackStatus('已暂停');
});
audio.addEventListener('error', () => {
  if (audio.error && !playbackRequest) { syncPlayIcon(false); setPlaybackStatus('播放失败，请重试'); }
});

function syncPlayIcon(playing) {
  $('#playBtn').setAttribute('aria-label', playing ? '暂停' : '播放');
  $('.ic-play').style.display = playing ? 'none' : 'block';
  $('.ic-pause').style.display = playing ? 'block' : 'none';
}

/* time + seek */
function updatePlayerControls() {
  const index = queue.indexOf(currentToken);
  $('#playBtn').disabled = !currentToken && !queue.length;
  const wrap = $('#playMode').value === 'all' && index >= 0;
  $('#prevBtn').disabled = !wrap && index <= 0;
  $('#nextBtn').disabled = !wrap && (index < 0 || index >= queue.length - 1);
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
audio.volume = 1;
document.querySelectorAll('.hotkey-modifier').forEach(key => {
  key.textContent = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl';
});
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
  if (!$('#hotkeysEnabled').checked || e.defaultPrevented || e.isComposing || e.altKey || e.shiftKey
      || e.target.closest('input:not([type="checkbox"]):not([type="radio"]):not([type="range"]):not([type="button"]):not([type="submit"]),select,textarea,[contenteditable]:not([contenteditable="false"]),dialog[open]')) return;
  const key = e.key || ({KeyP: 'p', Space: ' '}[e.code] || e.code);
  const modifier = /Mac|iPhone|iPad/.test(navigator.platform) ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
  if (!e.ctrlKey && !e.metaKey && (key?.toLowerCase() === 'p' || (key === ' ' && !e.target.closest('button,a,input,select')))) {
    if (e.repeat) return;
    e.preventDefault(); $('#playBtn').click();
  } else if (modifier && ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(key)) {
    e.preventDefault();
    if (key === 'ArrowLeft') step(-1);
    else if (key === 'ArrowRight') step(1);
    else {
      const volume = $('#volTrack');
      volume.value = Math.max(0, Math.min(100, Number(volume.value) + (key === 'ArrowUp' ? 5 : -5)));
      volume.dispatchEvent(new Event('input', {bubbles: true}));
    }
  }
});

updatePlayerControls();
restoreBatchProgress();
loadSources().then(() => {
  const match = location.hash.match(/^#album\/([a-f0-9]{16})$/);
  document.querySelector(`input[name="category"][value="${match ? 'audio' : 'music'}"]`).checked = true;
  $('#categories').dispatchEvent(new Event('change'));
  if (match) {
    history.replaceState(null, '', `#album/${match[1]}`);
    openAlbum(match[1]);
  }
}).catch(() => toast('平台列表加载失败，请刷新页面重试'));
