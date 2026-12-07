// node check_playback.cjs：点击入队、重复曲目与三种播放模式。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const code = fs.readFileSync(require('node:path').join(__dirname, 'static/app.js'), 'utf8');
const elements = new Map();
const $ = id => {
  if (!elements.has(id)) elements.set(id, {dataset: {}, style: {}, value: 'all', setAttribute() {}, addEventListener(type, fn) { this[type] = fn; }});
  return elements.get(id);
};
let plays = 0;
const audio = {pause() { this.paused = true; }, load() {}, removeAttribute() { this.src = ''; }, getAttribute() { return this.src; },
  play() { plays++; this.paused = false; return Promise.resolve(); }, addEventListener(type, fn) { this['on' + type] = fn; }};
const tracks = new Map(['a', 'b', 'c'].map(token => [token, {token, identifier: token, source: 'QQ', song_name: token, kind: 'track'}]));
tracks.set('album', {kind: 'album'});
const context = vm.createContext({$, audio, tracks, queue: [], currentToken: null,
  playbackRequest: null, playbackGeneration: 0, AbortController,
  audioCtx: {state: 'running'}, ensureAudioGraph() {}, loadLyrics() {}, toast() {},
  document: {querySelectorAll: () => [], querySelector: () => null},
});
vm.runInContext(code.slice(code.indexOf('function play(token)'), code.indexOf("audio.addEventListener('loadedmetadata'")), context);
context.updatePlayerControls();
assert.equal($('#playBtn').disabled, true);
context.play('album');
assert.equal(plays, 0);
context.play('a'); context.play('b'); context.play('a');
assert.deepEqual([...context.queue], ['a', 'b']);
assert.equal(context.queue.includes('c'), false);
audio.onended(); assert.equal(context.currentToken, 'b');
audio.onended(); assert.equal(context.currentToken, 'a');
assert.equal($('#prevBtn').disabled, false);
$('#playMode').value = 'sequence'; $('#playMode').change();
assert.equal($('#prevBtn').disabled, true);
audio.onended(); assert.equal(context.currentToken, 'b');
const stopped = plays;
audio.onended(); assert.equal(plays, stopped);
assert.equal($('#nextBtn').disabled, true);
$('#playMode').value = 'one';
audio.onended(); assert.equal(plays, stopped + 1);
assert.equal(context.currentToken, 'b');
context.step(-1); assert.equal(context.currentToken, 'a');
tracks.set('a-new', {...tracks.get('a'), token: 'a-new'});
context.play('a-new');
assert.deepEqual([...context.queue], ['a-new', 'b']);
context.queue = ['a-new']; $('#playMode').value = 'all';
audio.onended(); assert.equal(context.currentToken, 'a-new');
// 搜索和目录渲染不能写入或清空队列；只允许 play() 加入。
const beforePlay = code.slice(0, code.indexOf('function play(token)'));
assert.equal((beforePlay.match(/queue\s*=\s*\[\]/g) || []).length, 1);
assert.equal(beforePlay.includes('queue.push('), false);
console.log('仅点击入队、同曲去重、顺序停止、单曲循环及全部循环检查通过');
const flush = () => new Promise(resolve => setImmediate(resolve));
(async () => {
  let finish;
  context.fetch = () => new Promise(resolve => { finish = resolve; });
  tracks.set('lazy', {token: 'lazy', kind: 'track', needs_resolution: true});
  context.play('lazy');
  assert.equal($('#playbackStatus').textContent, '正在解析…');
  assert.equal(audio.src, '');
  finish({ok: true, json: async () => ({ok: true})}); await flush();
  assert.equal($('#playbackStatus').textContent, '正在缓冲…');
  audio.onplaying(); assert.equal($('#playbackStatus').textContent, '正在播放');
  audio.onwaiting(); assert.equal($('#playbackStatus').textContent, '正在缓冲…');
  tracks.get('lazy').needs_resolution = true;
  context.play('lazy'); const stale = finish;
  context.play('a'); stale({ok: true, json: async () => ({ok: true})}); await flush();
  assert.equal(audio.src, '/api/stream/a', '旧解析结果不能切回旧歌曲');
  context.play('lazy'); $('#playBtn').onclick();
  assert.equal($('#playbackStatus').textContent, '已取消解析');
  context.fetch = async () => ({ok: false, json: async () => ({error: '解析失败'})});
  context.play('lazy'); await flush();
  assert.equal($('#playbackStatus').textContent, '解析失败');
  console.log('解析、缓冲、播放、取消及过期请求隔离检查通过');
})().catch(error => { console.error(error); process.exitCode = 1; });
