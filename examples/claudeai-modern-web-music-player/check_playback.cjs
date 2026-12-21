// node check_playback.cjs：点击入队、重复曲目与三种播放模式。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const code = fs.readFileSync(require('node:path').join(__dirname, 'static/app.js'), 'utf8');
const elements = new Map();
const $ = id => {
  if (!elements.has(id)) elements.set(id, {dataset: {}, style: {}, value: 'all',
    setAttribute(k, v) { this[k] = v; }, getAttribute(k) { return this[k]; }, removeAttribute(k) { delete this[k]; },
    showModal() { this.open = true; }, close() { this.open = false; }, focus() { focused = id; },
    addEventListener(type, fn) { this[type] = fn; }});
  return elements.get(id);
};
let plays = 0, focused = '';
const audio = {pause() { this.paused = true; }, load() {}, removeAttribute() { this.src = ''; }, getAttribute() { return this.src; },
  play() { plays++; this.paused = false; return Promise.resolve(); }, addEventListener(type, fn) { this['on' + type] = fn; }};
const tracks = new Map(['a', 'b', 'c'].map(token => [token, {token, identifier: token, source: 'QQ', song_name: token, kind: 'track'}]));
tracks.set('album', {kind: 'album'});
const context = vm.createContext({$, audio, tracks, queue: [], currentToken: null,
  playbackRequest: null, playbackGeneration: 0, AbortController,
  audioCtx: {state: 'running'}, ensureAudioGraph() {}, loadLyrics() {}, toast() {}, setLyricsOpen() {}, syncLyric() {},
  confirm: () => true, esc: s => s || '',
  document: {querySelectorAll: () => [], querySelector: () => null},
});
vm.runInContext(code.slice(code.indexOf('let queueVersion'), code.indexOf('/* visualizer */')), context);
context.updatePlayerControls();
assert.equal($('#playBtn')['aria-disabled'], 'true');
assert.equal($('#playerMore')['aria-disabled'], 'true');
$('#playBtn').onclick();
context.play('album');
assert.equal(plays, 0);
assert.equal(context.enqueue('a'), true);
assert.equal(context.enqueue('a'), false);
assert.equal(context.enqueue('album'), false);
assert.equal(plays, 0);
$('#playBtn').onclick(); assert.equal(context.currentToken, 'a');
assert.equal($('#playerMore')['aria-disabled'], 'false');
$('#playerMore').setAttribute('aria-expanded', 'true');
context.closeTrackMenu = restore => {
  assert.equal(restore, true);
  $('#playerMore').setAttribute('aria-expanded', 'false');
};
audio.duration = 120; audio.onloadedmetadata();
assert.equal($('#seekTrack')['aria-disabled'], 'false');
audio.currentTime = 12.4; audio.ontimeupdate();
assert.equal($('#seekTrack')['aria-valuetext'], '0:12，共 2:00');
audio.onemptied();
assert.equal($('#seekTrack')['aria-disabled'], 'true');
assert.equal($('#seekTrack').max, 0);
context.play('b');
assert.equal($('#playerMore')['aria-expanded'], 'false');
context.play('a');
assert.deepEqual([...context.queue], ['b', 'a']);
assert.equal(context.queue.includes('c'), false);
audio.onended(); assert.equal(context.currentToken, 'b');
audio.onended(); assert.equal(context.currentToken, 'a');
assert.equal($('#prevBtn')['aria-disabled'], 'false');
context.play('b');
$('#playMode').value = 'sequence'; $('#playMode').change();
assert.equal($('#prevBtn')['aria-disabled'], 'true');
$('#prevBtn').onclick(); assert.equal(context.currentToken, 'b');
audio.onended(); assert.equal(context.currentToken, 'a');
const stopped = plays;
audio.onended(); assert.equal(plays, stopped);
assert.equal($('#nextBtn')['aria-disabled'], 'true');
$('#playMode').value = 'one';
audio.onended(); assert.equal(plays, stopped + 1);
assert.equal(context.currentToken, 'a');
context.step(-1); assert.equal(context.currentToken, 'b');
tracks.set('a-new', {...tracks.get('a'), token: 'a-new'});
context.play('a-new');
assert.deepEqual([...context.queue], ['b', 'a-new']);
context.queue = ['a-new']; $('#playMode').value = 'all';
audio.onended(); assert.equal(context.currentToken, 'a-new');
// 搜索和目录渲染不能自动写入或清空队列。
const beforePlay = code.slice(0, code.indexOf('function enqueue('));
assert.equal((beforePlay.match(/queue\s*=\s*\[\]/g) || []).length, 1);
assert.equal(beforePlay.includes('queue.push('), false);
const act = (index, action) => {
  const button = {dataset: {action}, getAttribute() {}, closest: () => ({dataset: {index}})};
  $('#queueList').onclick({target: {closest: () => button}});
};
context.enqueue('b'); context.enqueue('c');
$('#queueOpen').onclick();
assert.equal($('#queueDialog').open, true);
assert.match($('#queueList').innerHTML, /aria-current="true"/);
act(1, 'up');
assert.deepEqual([...context.queue], ['b', 'a-new', 'c']);
assert.match(focused, /data-index="0".*data-action="up"/);
act(1, 'down');
assert.equal(context.currentToken, 'a-new');
act(0, 'remove');
assert.deepEqual([...context.queue], ['c', 'a-new']);
assert.equal(context.currentToken, 'a-new');
act(1, 'remove');
assert.equal(context.currentToken, 'c');
act(0, 'play'); assert.equal($('#queueDialog').open, false);
audio.pause(); act(0, 'remove');
assert.equal(context.currentToken, null);
assert.equal(focused, '#queueClose');
assert.equal(audio.src, '');
console.log('队列添加、去重、排序、移除、焦点保持及三种播放模式检查通过');
const flush = () => new Promise(resolve => setImmediate(resolve));
(async () => {
  let observe;
  context.IntersectionObserver = class {
    constructor(callback) { observe = callback; }
    unobserve() {}
  };
  vm.runInContext(code.slice(code.indexOf('const pendingSizes'), code.indexOf('function addRow(')), context);
  const rows = ['one', 'two', 'three'].map(token => {
    tracks.set(token, {token, needs_resolution: true});
    const cell = {classList: {toggle() {}}};
    return {dataset: {token}, isConnected: true, querySelector: () => cell};
  });
  const pending = [];
  const beforeSizes = plays;
  context.document.querySelector = selector => rows.find(row => selector.includes(`"${row.dataset.token}"`));
  context.fetch = () => new Promise(resolve => pending.push(resolve));
  observe(rows.map(target => ({target, isIntersecting: true})));
  assert.equal(pending.length, 2);
  observe([{target: rows[2], isIntersecting: false}]);
  pending[0]({ok: true, json: async () => ({file_size: '2 MB'})});
  pending[1]({ok: false, json: async () => ({error: '不可用'})});
  await flush();
  assert.equal(pending.length, 2);
  assert.equal(rows[0].querySelector().textContent, '2 MB');
  assert.equal(tracks.get('one').needs_resolution, false);
  context.document.querySelector = () => null;
  assert.equal(tracks.get('two').needs_resolution, true);
  assert.equal(plays, beforeSizes);
  console.log('可见单集静默补查大小、并发限制和移出视口检查通过');
  let finish;
  context.fetch = () => new Promise(resolve => { finish = resolve; });
  tracks.set('lazy', {token: 'lazy', kind: 'track', needs_resolution: true, file_size: '1–2 MB'});
  context.play('lazy');
  assert.equal($('#playbackStatus').textContent, '正在解析…');
  assert.equal(audio.src, '');
  finish({ok: true, json: async () => ({ok: true, file_size: '2 MB'})}); await flush();
  assert.equal(tracks.get('lazy').file_size, '2 MB');
  assert.equal($('#playbackStatus').textContent, '正在缓冲…');
  audio.onplaying(); assert.equal($('#playbackStatus').textContent, '正在播放');
  audio.onwaiting(); assert.equal($('#playbackStatus').textContent, '正在缓冲…');
  assert.equal($('#playbackError').textContent, '');
  tracks.get('lazy').needs_resolution = true;
  context.play('lazy'); const stale = finish;
  context.play('a'); stale({ok: true, json: async () => ({ok: true})}); await flush();
  assert.equal(audio.src, '/api/stream/a', '旧解析结果不能切回旧歌曲');
  context.play('lazy'); $('#playBtn').onclick();
  assert.equal($('#playbackStatus').textContent, '已取消解析');
  context.play('lazy');
  $('#queueClear').onclick();
  finish({ok: true, json: async () => ({ok: true})}); await flush();
  assert.equal(context.queue.length, 0);
  assert.equal(audio.src, '');
  assert.equal(context.currentToken, null);
  context.fetch = async () => ({ok: false, json: async () => ({error: '解析失败'})});
  context.play('lazy'); await flush();
  assert.equal($('#playbackStatus').textContent, '解析失败');
  assert.equal($('#playbackError').textContent, '解析失败');
  console.log('解析、缓冲、播放、取消及过期请求隔离检查通过');
  context.stopPlayback();
  const beforeRestore = plays, writes = [];
  context.fetch = async (url, options) => {
    assert.equal(url, '/api/queue');
    if (options.method === 'PUT') {
      assert.equal(options.headers['If-Match'], String(writes.length));
      writes.push(JSON.parse(options.body));
    }
    return {ok: true, headers: {get: () => String(writes.length)}, json: async () => [tracks.get('b'), tracks.get('a')]};
  };
  await context.restoreQueue();
  assert.equal(plays, beforeRestore);
  assert.deepEqual([...context.queue], ['b', 'a']);
  context.play('c');
  context.step(1);
  assert.equal(context.currentToken, 'b');
  act(1, 'down');
  $('#queueClear').onclick();
  await flush();
  assert.deepEqual(writes, [['c', 'b', 'a'], ['c', 'a', 'b'], []]);
  console.log('恢复队列不自动播放、新点播放队首、切歌保持顺序及保存检查通过');
})().catch(error => { console.error(error); process.exitCode = 1; });
