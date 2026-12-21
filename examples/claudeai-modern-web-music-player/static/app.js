'use strict';

/* ------------------------------------------------------------------ */
/* state + refs                                                        */
/* ------------------------------------------------------------------ */
const $ = (s) => document.querySelector(s);
const audio = $('#audio');
const tracks = new Map();          // token -> payload
let queue = [];                    // 新点播放队首，手动添加放队尾。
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
  setStatus(false, '');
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
  const available = searchResults.length && searchRequest?.hasMore;
  $('#loadMoreArea').hidden = !!activeAlbumToken || !available;
  $('#loadMore').disabled = !!searchES;
  $('#loadMore').textContent = searchES ? '正在加载…' : '加载更多';
}
$('#loadMore').addEventListener('click', () => runSearch(true));
function runSearch(more = false) {
  if (more && (!searchRequest?.hasMore || searchES)) return;
  const q = more ? searchRequest.keyword : $('#searchInput').value.trim();
  if (!q) { toast('请输入搜索关键词'); $('#searchInput').focus(); return; }
  const srcs = more ? searchRequest.sources : activeSources();
  if (!srcs.length) { toast('请至少勾选一个平台'); return; }
  if (searchES) { searchES.close(); searchES = null; }
  closeAlbumView();
  if (!more) {
    searchResults = [];
    searchScroll = 0;
    searchRequest = {keyword: q, sources: srcs, page: 0, hasMore: srcs.some(source => source !== 'ITunesMusicClient')};
    $('#results').innerHTML = '';
    $('#batchStatus').textContent = '';
  }
  syncBatchSelection();
  $('#placeholder').hidden = true;
  $('#resultsHead').hidden = !searchResults.length;
  $('#searchBtn').disabled = true;
  $('#searchAnnouncement').textContent = '';
  setStatus(true, more ? '正在加载下一页…' : '搜索中…');
  loadSearchPage(searchResults.length, searchRequest.page + 1);
}

function loadSearchPage(startCount, firstPage) {
  const {keyword: q, sources: srcs} = searchRequest;
  const page = searchRequest.page + 1;
  const before = searchResults.length;
  const key = track => `${track.source}:${track.kind}:${track.identifier || track.token}`;
  const seen = new Set(searchResults.map(key));
  const es = new EventSource(`/api/search?q=${encodeURIComponent(q)}&sources=${srcs.join(',')}&page=${page}`);
  searchES = es;
  syncLoadMore();
  es.addEventListener('result', ev => {
    if (searchES !== es) return;
    const track = JSON.parse(ev.data);
    if (seen.has(key(track))) return;
    seen.add(key(track));
    searchResults.push(track);
    tracks.set(track.token, track);
    addRow(track);
    $('#resultsHead').hidden = false;
  });
  es.addEventListener('done', () => {
    if (searchES !== es) return;
    es.close(); searchES = null;
    searchRequest.page = page;
    const added = searchResults.length - startCount;
    searchRequest.hasMore = searchRequest.hasMore && searchResults.length > before && page < 1000;
    // ponytail: 每次最多补两页，避免平台只返回零星结果时持续请求。
    if (added < 20 && searchRequest.hasMore && page - firstPage < 2) return loadSearchPage(startCount, firstPage);
    $('#searchBtn').disabled = false;
    $('#resultsHead').hidden = !searchResults.length;
    $('#placeholder').hidden = !!searchResults.length;
    if (!searchResults.length) {
      $('#placeholder').querySelector('h2').textContent = '没有找到可用结果';
      $('#placeholder').querySelector('p').textContent = '请更换关键词或平台后重新搜索。';
    }
    setStatus(false, added ? '' : startCount ? '没有更多可用结果' : '没有找到可用结果', !added);
    syncLoadMore();
  });
  es.onerror = () => {
    if (searchES !== es) return;
    es.close(); searchES = null;
    $('#searchBtn').disabled = false;
    setStatus(false, searchResults.length && searchRequest.hasMore ? '搜索连接中断，已保留收到的结果，可点击加载更多重试本页。' : '搜索连接中断，请重新搜索。', true);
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
  $('#searchAnnouncement').textContent = '';
  $('#albumNote').textContent = '正在加载单集…';
  $('#refreshAlbum').disabled = true;
  $('#results').innerHTML = '';
  $('#resultsHead').hidden = true;
  $('#placeholder').hidden = true;
  $('#searchBtn').disabled = false;
  $('#titleHeading').textContent = '单集 / 节目';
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
    syncBatchSelection();
    $('#rangeEnd').value = data.tracks.length || 1;
    $('#resultsHead').hidden = !data.tracks.length;
    $('#resultsHead').setAttribute('aria-label', `${data.album.song_name}单集目录`);
  } catch (error) {
    if (error.name !== 'AbortError') {
      $('#albumTitle').textContent = '专辑目录未能加载';
      $('#albumNote').textContent = error.message;
      $('#searchAnnouncement').textContent = error.message;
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
// 超出搜索等待时间后，仅补查可见行，给播放和搜索留出连接。
const pendingSizes = new Set();
let activeSizes = 0;
const sizeObserver = typeof IntersectionObserver === 'undefined' ? null : new IntersectionObserver(entries => {
  for (const {target, isIntersecting} of entries) {
    if (!target.isConnected) sizeObserver.unobserve(target);
    if (isIntersecting && target.isConnected) pendingSizes.add(target);
    else pendingSizes.delete(target);
  }
  loadVisibleSizes();
});
function loadVisibleSizes() {
  for (const row of pendingSizes) {
    if (activeSizes >= 2) break;
    pendingSizes.delete(row);
    sizeObserver.unobserve(row);
    const track = tracks.get(row.dataset.token);
    if (!row.isConnected || !track?.needs_resolution || track.token === currentToken) continue;
    activeSizes++;
    prepareTrack(track, {preview: true}).then(result => {
      if (track.needs_resolution) applyPrepared(track, result);
    }).catch(() => {}).finally(() => {
      activeSizes--;
      loadVisibleSizes();
    });
  }
}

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
      <button type="button" class="a-more" title="更多操作" aria-label="更多操作 ${esc(t.song_name)}"
              aria-haspopup="menu" aria-controls="trackMenu" aria-expanded="false">…</button>
      `}
    </div></td>`;
  if (!isAlbum) {
    li.querySelector('.a-play').onclick = (e) => { e.stopPropagation(); play(t.token); };
    bindTrackMenu(li.querySelector('.a-more'), () => t);
    li.ondblclick = (event) => { if (!event.target.closest('a,button,input')) play(t.token); };
  }
  const selection = li.querySelector('.episode-select');
  if (selection) {
    selection.onclick = (e) => e.stopPropagation();
    selection.ondblclick = (e) => e.stopPropagation();
  }
  $('#results').appendChild(li);
  if (!isAlbum && t.needs_resolution && !t.preview_failed && t.source !== 'ITunes') {
    sizeObserver?.observe(li);
  }
}

const ICON_PLAY = `<svg viewBox="0 0 24 24" width="16" height="16"><path d="M8 5v14l11-7z" fill="currentColor"/></svg>`;
const esc = (s) => (s || '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

/* ------------------------------------------------------------------ */
/* 更多操作 */
const trackMenu = $('#trackMenu');
let menuButton = null;
function bindTrackMenu(button, getTrack) {
  button.onclick = () => openTrackMenu(button, getTrack());
  button.onkeydown = event => {
    if (event.defaultPrevented || event.isComposing || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return;
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const track = getTrack();
    if (!track) return;
    event.preventDefault();
    openTrackMenu(button, track, event.key === 'ArrowUp');
  };
}
bindTrackMenu($('#playerMore'), () => tracks.get(currentToken));

function closeTrackMenu(restoreFocus = false) {
  if (!menuButton) return;
  const button = menuButton;
  menuButton = null;
  button.setAttribute('aria-expanded', 'false');
  trackMenu.hidden = true;
  if (restoreFocus) button.focus({preventScroll: true});
}

function openTrackMenu(button, track, last = false) {
  if (!track) return;
  if (menuButton === button) return closeTrackMenu(true);
  closeTrackMenu();
  menuButton = button;
  button.setAttribute('aria-expanded', 'true');
  trackMenu.setAttribute('aria-label', '更多操作 ' + track.song_name);
  $('#trackDownload').href = '/api/download/' + encodeURIComponent(track.token);
  $('#queueAdd').onclick = () => {
    closeTrackMenu(true);
    const added = enqueue(track.token);
    if (added) updatePlayerControls();
    toast(added ? '已加入播放队列' : '已在播放队列中');
  };
  trackMenu.hidden = false;
  const box = button.getBoundingClientRect();
  const top = box.bottom + 6 + trackMenu.offsetHeight <= innerHeight ? box.bottom + 6 : box.top - trackMenu.offsetHeight - 6;
  trackMenu.style.top = Math.max(4, top) + 'px';
  trackMenu.style.left = Math.max(4, Math.min(box.right, innerWidth - 4) - trackMenu.offsetWidth) + 'px';
  (last ? trackMenu.lastElementChild : trackMenu.firstElementChild).focus({preventScroll: true});
}
$('#trackDownload').onclick = () => closeTrackMenu(true);
trackMenu.onkeydown = event => {
  const {key, target} = event;
  if (event.defaultPrevented || event.isComposing || event.ctrlKey || event.altKey || event.metaKey) return;
  if (key === 'Tab') return closeTrackMenu(true);
  if (!['Escape', 'ArrowDown', 'ArrowUp', 'Home', 'End', ' '].includes(key)) return;
  event.preventDefault();
  if (key === 'Escape') return closeTrackMenu(true);
  if (key === ' ') {
    if (!event.repeat) target.click();
    return;
  }
  const first = trackMenu.firstElementChild, last = trackMenu.lastElementChild;
  const next = key === 'ArrowDown' ? target.nextElementSibling || first :
    key === 'ArrowUp' ? target.previousElementSibling || last : key === 'Home' ? first : last;
  next.focus({preventScroll: true});
};
for (const type of ['pointerdown', 'focusin']) {
  document.addEventListener(type, event => {
    if (menuButton && !trackMenu.contains(event.target) && !menuButton.contains(event.target)) closeTrackMenu();
  });
}
window.addEventListener('resize', () => closeTrackMenu(true));
window.addEventListener('scroll', () => closeTrackMenu(true));
$('#mainContent').addEventListener('scroll', () => closeTrackMenu(true));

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

let queueVersion = null;
let queueWrite = Promise.resolve();
async function restoreQueue() {
  try {
    const response = await fetch('/api/queue', {cache: 'no-store'});
    const items = await response.json();
    if (!response.ok || !Array.isArray(items)) throw Error(items.error || '播放队列读取失败');
    for (const t of items) tracks.set(t.token, t);
    queue = items.map(t => t.token);
    queueVersion = response.headers.get('ETag');
    updatePlayerControls();
    if ($('#queueDialog').open) renderQueue();
  } catch (error) {
    toast('队列未能恢复，本页更改不会保存，请刷新重试');
  }
}

function saveQueue() {
  if (!queueVersion) return;
  const body = JSON.stringify(queue);
  // 按操作顺序写入，避免较慢的旧请求覆盖刚调整的顺序。
  queueWrite = queueWrite.then(async () => {
    const response = await fetch('/api/queue', {
      method: 'PUT', headers: {'Content-Type': 'application/json', 'If-Match': queueVersion},
      body, keepalive: body.length <= 65536,
    });
    if (!response.ok) throw Error((await response.json()).error);
    queueVersion = response.headers.get('ETag');
  }).catch(error => toast(error.message || '播放队列保存失败'));
}

function enqueue(token, playNow = false) {
  const t = tracks.get(token);
  if (!t || t.kind === 'album') return false;
  const existing = queue.findIndex(id => id === token || (t.identifier && tracks.get(id)?.identifier === t.identifier && tracks.get(id)?.source === t.source));
  if (existing < 0) {
    if (playNow) queue.unshift(token);
    else queue.push(token);
  } else if (playNow && queue[existing] !== token) {
    queue[existing] = token;
  } else return false;
  saveQueue();
  return existing < 0;
}

function resetPlayback() {
  if ($('#playerMore').getAttribute('aria-expanded') === 'true') closeTrackMenu(true);
  playbackGeneration++;
  playbackRequest?.abort();
  playbackRequest = null;
  audio.pause();
  audio.removeAttribute('src');
  audio.load();
  setSeekDuration(0);
  document.querySelectorAll('.row.playing').forEach(r => r.classList.remove('playing'));
  $('#npCover').innerHTML = '<div class="np-cover-fallback">♪</div>';
}

async function prepareTrack(track, {signal, preview = false}) {
  const response = await fetch(`/api/prepare/${track.token}${preview ? '?preview=1' : ''}`, {method: 'POST', signal});
  const result = await response.json();
  if (!response.ok) throw Error(result.error || '解析失败，请重试');
  return result;
}

function applyPrepared(track, result) {
  track.needs_resolution = false;
  track.file_size = result.file_size || track.file_size;
  track.duration = result.duration || track.duration;
  track.lossless = result.lossless;
  const row = document.querySelector(`.row[data-token="${track.token}"]`);
  if (!row) return;
  row.querySelector('.r-dur').textContent = track.duration || '—';
  const size = row.querySelector('.r-size');
  size.textContent = track.file_size || '—';
  size.classList.toggle('lossless', !!track.lossless);
}

function play(token) {
  const t = tracks.get(token);
  if (!t || t.kind === 'album') return;
  enqueue(token, true);
  currentToken = token;
  resetPlayback();
  const generation = playbackGeneration;
  ensureAudioGraph();
  if (audioCtx.state === 'suspended') audioCtx.resume();

  // now-playing meta
  $('#player').dataset.empty = 'false';
  $('#npTitle').textContent = t.song_name;
  $('#npArtist').textContent = t.singers;
  updatePlayerControls();
  const cv = $('#npCover');
  if (t.cover_url) {
    const img = new Image();
    img.onload = () => { if (generation === playbackGeneration) cv.replaceChildren(img); };
    img.src = `/api/cover/${token}`;
  }

  const row = document.querySelector(`.row[data-token="${token}"]`);
  if (row) row.classList.add('playing');

  const start = () => {
    if (generation !== playbackGeneration) return;
    setPlaybackStatus('正在缓冲…');
    audio.src = `/api/stream/${token}`;
    audio.play().catch(error => {
      if (generation === playbackGeneration && error.name !== 'AbortError') setPlaybackStatus('播放失败，请重试', true);
    });
    loadLyrics(token);
  };
  if (!t.needs_resolution) { start(); return; }
  const controller = new AbortController();
  playbackRequest = controller;
  setPlaybackStatus('正在解析…');
  syncPlayIcon(true);
  prepareTrack(t, {signal: controller.signal})
    .then(result => {
      if (generation !== playbackGeneration) return;
      playbackRequest = null;
      applyPrepared(t, result);
      start();
    }).catch(error => {
      if (generation !== playbackGeneration || error.name === 'AbortError') return;
      playbackRequest = null;
      syncPlayIcon(false);
      setPlaybackStatus(error.message, true);
    });
}

function setPlaybackStatus(text, failed = false) {
  if ($('#playbackStatus').textContent === text) return;
  $('#playbackStatus').textContent = text;
  $('#playbackError').textContent = failed ? text : '';
}

function step(dir) {
  if (!currentToken) return;
  const i = queue.indexOf(currentToken);
  if (i < 0 || !queue.length) return;
  const next = queue[$('#playMode').value === 'all' ? (i + dir + queue.length) % queue.length : i + dir];
  if (next) play(next);
}

function renderQueue() {
  $('#queueEmpty').hidden = queue.length > 0;
  $('#queueClear').disabled = !queue.length;
  $('#queueList').innerHTML = queue.map((token, i) => {
    const t = tracks.get(token), name = esc(t.song_name);
    return `<li data-index="${i}"><div class="queue-row">
      <button type="button" class="queue-play" data-action="play" ${token === currentToken ? 'aria-current="true"' : ''}>
        <span class="sr-only">播放 </span>${name}<small>${esc(t.singers)} · ${esc(t.source_label || t.source)}</small>
      </button>
      <button type="button" data-action="up" aria-label="上移 ${name}" aria-disabled="${i === 0}">上移</button>
      <button type="button" data-action="down" aria-label="下移 ${name}" aria-disabled="${i === queue.length - 1}">下移</button>
      <button type="button" data-action="remove" aria-label="移除 ${name}">移除</button>
    </div></li>`;
  }).join('');
}

function removeFromQueue(index) {
  const removed = queue.splice(index, 1)[0];
  saveQueue();
  if (removed === currentToken) {
    const next = queue[index] || ($('#playMode').value === 'all' && queue[0]);
    if (next && (playbackRequest || (!audio.paused && !audio.ended))) return play(next);
    stopPlayback();
  }
  updatePlayerControls();
}

function stopPlayback() {
  currentToken = null;
  resetPlayback();
  setLyricsOpen(false);
  syncPlayIcon(false);
  setPlaybackStatus('');
  $('#player').dataset.empty = 'true';
  $('#npTitle').textContent = '未在播放';
  $('#npArtist').textContent = '选择一首歌开始';
}

$('#queueOpen').onclick = () => {
  $('#queueMessage').textContent = '';
  renderQueue();
  $('#queueDialog').showModal();
  $('#queueList [aria-current]')?.focus();
};
$('#queueClose').onclick = () => $('#queueDialog').close();
$('#queueClear').onclick = () => {
  if (!queue.length || !confirm('清空播放队列并停止播放？')) return;
  queue.length = 0;
  saveQueue();
  stopPlayback();
  updatePlayerControls();
  renderQueue();
  $('#queueClose').focus();
  $('#queueMessage').textContent = '播放队列已清空';
};
$('#queueList').onclick = event => {
  const button = event.target.closest('button');
  if (!button || button.getAttribute('aria-disabled') === 'true') return;
  const action = button.dataset.action;
  const index = Number(button.closest('li').dataset.index);
  const token = queue[index];
  if (action === 'play') {
    $('#queueDialog').close();
    play(token);
    return;
  }
  let target;
  if (action === 'remove') {
    removeFromQueue(index);
    target = Math.min(index, queue.length - 1);
    $('#queueMessage').textContent = queue.length ? '已移除 ' + tracks.get(token).song_name : '播放队列已清空';
  } else {
    target = index + (action === 'up' ? -1 : 1);
    [queue[index], queue[target]] = [queue[target], queue[index]];
    saveQueue();
    updatePlayerControls();
    $('#queueMessage').textContent = `已移至第 ${target + 1} 项`;
  }
  renderQueue();
  (target < 0 ? $('#queueClose') : $(`#queueList li[data-index="${target}"] [data-action="${action}"]`)).focus();
};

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
  if (audio.error && !playbackRequest) { syncPlayIcon(false); setPlaybackStatus('播放失败，请重试', true); }
});

function syncPlayIcon(playing) {
  $('#playBtn').setAttribute('aria-label', playing ? '暂停' : '播放');
  $('.ic-play').style.display = playing ? 'none' : 'block';
  $('.ic-pause').style.display = playing ? 'block' : 'none';
}

/* time + seek */
function updatePlayerControls() {
  const index = queue.indexOf(currentToken);
  // 保持不可用控件可聚焦，切歌时不打断旁白光标跟踪。
  $('#playBtn').setAttribute('aria-disabled', String(!currentToken && !queue.length));
  const wrap = $('#playMode').value === 'all' && index >= 0;
  $('#prevBtn').setAttribute('aria-disabled', String(!wrap && index <= 0));
  $('#nextBtn').setAttribute('aria-disabled', String(!wrap && (index < 0 || index >= queue.length - 1)));
  $('#lyricsToggle').setAttribute('aria-disabled', String(!currentToken));
  $('#playerMore').setAttribute('aria-disabled', String(!currentToken));
  if ($('#queueDialog').open) {
    $('#queueList [aria-current]')?.removeAttribute('aria-current');
    $(`#queueList li[data-index="${index}"] .queue-play`)?.setAttribute('aria-current', 'true');
  }
}
function setSeekDuration(duration) {
  const seek = $('#seekTrack');
  const available = Number.isFinite(duration) && duration > 0;
  seek.max = available ? duration : 0;
  seek.setAttribute('aria-disabled', String(!available));
}
audio.addEventListener('loadedmetadata', () => {
  $('#durTime').textContent = fmt(audio.duration);
  setSeekDuration(audio.duration);
});
audio.addEventListener('emptied', () => {
  setSeekDuration(0);
  $('#seekTrack').value = 0;
  $('#seekTrack').setAttribute('aria-valuetext', '0:00');
  $('#curTime').textContent = $('#durTime').textContent = '0:00';
});
audio.addEventListener('timeupdate', () => {
  const d = audio.duration || 0, c = audio.currentTime || 0;
  const seek = $('#seekTrack'), time = fmt(c), description = `${time}，共 ${fmt(d)}`;
  if ($('#curTime').textContent !== time) $('#curTime').textContent = time;
  if (seek.valueAsNumber !== Math.floor(c)) seek.value = Math.floor(c);
  if (seek.getAttribute('aria-valuetext') !== description) seek.setAttribute('aria-valuetext', description);
  syncLyric(c);
});
function fmt(s) { if (!isFinite(s)) return '0:00'; s = Math.floor(s); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; }

$('#seekTrack').addEventListener('input', (event) => {
  if (event.target.getAttribute('aria-disabled') !== 'true' && Number.isFinite(audio.duration)) audio.currentTime = Number(event.target.value);
});
audio.volume = 1;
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
  $('#lyricsToggle').setAttribute('aria-expanded', String(open));
  $('#lyricsToggle').setAttribute('aria-label', open ? '隐藏歌词' : '显示歌词');
  if (open) $('#lyricsClose').focus();
  else if (returnFocus) $('#lyricsToggle').focus();
}
$('#lyricsToggle').onclick = () => {
  if ($('#lyricsToggle').getAttribute('aria-disabled') !== 'true') setLyricsOpen($('#lyricsPanel').hidden);
};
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
const usesCommand = () => /Mac|iPhone|iPad/.test(navigator.platform);
document.querySelectorAll('[aria-keyshortcuts]').forEach(control => {
  const keys = control.getAttribute('aria-keyshortcuts');
  const title = control.title;
  function updateShortcut() {
    if ($('#hotkeysEnabled').checked) {
      control.setAttribute('aria-keyshortcuts', usesCommand() ? keys.replaceAll('Control+', 'Meta+') : keys);
      control.title = usesCommand() ? title.replaceAll('Ctrl+', '⌘+') : title;
    } else {
      control.removeAttribute('aria-keyshortcuts');
      control.removeAttribute('title');
    }
  }
  $('#hotkeysEnabled').addEventListener('change', updateShortcut);
  updateShortcut();
});
document.addEventListener('keydown', (e) => {
  if (!$('#hotkeysEnabled').checked || e.defaultPrevented || e.isComposing || e.altKey || e.shiftKey
      || e.target.closest('input,select,textarea,[contenteditable]:not([contenteditable="false"]),dialog[open],[role="menu"]')) return;
  const key = e.key || ({KeyP: 'p', KeyS: 's', KeyQ: 'q', Space: ' '}[e.code] || e.code);
  const modifier = usesCommand() ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
  const plain = !e.ctrlKey && !e.metaKey;
  if (plain && key?.toLowerCase() === 'q') {
    if (e.repeat) return;
    e.preventDefault();
    $('#queueOpen').click();
  } else if (plain && key?.toLowerCase() === 's') {
    if (e.repeat) return;
    e.preventDefault();
    const input = $('#searchInput');
    input.focus();
    input.select();
  } else if (plain && (key === 'ArrowLeft' || key === 'ArrowRight')) {
    if (!Number.isFinite(audio.duration) || audio.duration <= 0) return;
    e.preventDefault();
    audio.currentTime = Math.max(0, Math.min(audio.duration, audio.currentTime + (key === 'ArrowRight' ? 5 : -5)));
  } else if (plain && (key?.toLowerCase() === 'p' || (key === ' ' && !e.target.closest('button,a')))) {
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
restoreQueue().then(loadSources).then(() => {
  const match = location.hash.match(/^#album\/([a-f0-9]{16})$/);
  document.querySelector(`input[name="category"][value="${match ? 'audio' : 'music'}"]`).checked = true;
  $('#categories').dispatchEvent(new Event('change'));
  if (match) {
    history.replaceState(null, '', `#album/${match[1]}`);
    openAlbum(match[1]);
  }
}).catch(() => toast('平台列表加载失败，请刷新页面重试'));
