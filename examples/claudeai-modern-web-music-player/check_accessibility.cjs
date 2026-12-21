// node check_accessibility.cjs：原生控件快捷键与歌词焦点恢复回归检查。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const code = fs.readFileSync(path.join(__dirname, 'static/app.js'), 'utf8');
const elements = new Map();
let focus = '', prevented = false, plays = 0;
const $ = id => {
  if (!elements.has(id)) elements.set(id, {
    hidden: true, attrs: {}, classList: {toggle() {}},
    setAttribute(k, v) { this.attrs[k] = v; },
    getAttribute(k) { return this.attrs[k]; },
    removeAttribute(k) { delete this.attrs[k]; if (k === 'title') this.title = ''; },
    focus() { focus = id; }, click() { plays++; },
    addEventListener(type, fn) { this[type] = fn; },
  });
  return elements.get(id);
};
const document = {addEventListener(type, fn) { this[type] = fn; }};
let steps = 0;
const navigator = {platform: 'Win32'};
const audio = {currentTime: 12.5, duration: 20};
const context = vm.createContext({$, document, navigator, audio, Event, step(dir) { steps += dir; }});
$('#hotkeysEnabled').checked = true;
vm.runInContext(code.slice(code.indexOf('function setLyricsOpen('), code.indexOf('/* misc')), context);
$('#lyricsToggle').onclick();
assert.equal($('#lyricsPanel').hidden, false);
assert.equal($('#lyricsToggle').attrs['aria-expanded'], 'true');
assert.equal(focus, '#lyricsClose');
$('#lyricsPanel').keydown({key: 'Escape', preventDefault() { prevented = true; }});
assert.equal(prevented, true);
assert.equal($('#lyricsPanel').hidden, true);
assert.equal(focus, '#lyricsToggle');
const volume = $('#volTrack');
volume.title = 'Ctrl+↑ Ctrl+↓';
volume.setAttribute('aria-keyshortcuts', 'Control+ArrowUp Control+ArrowDown');
document.querySelectorAll = selector => selector === '[aria-keyshortcuts]' ? [volume] : [];
vm.runInContext(code.slice(code.indexOf('const usesCommand ='), code.lastIndexOf('updatePlayerControls();')), context);
for (const nativeControl of ['button', 'input', 'a', 'textarea']) {
  prevented = false;
  document.keydown({target: {closest: () => nativeControl}, code: 'Space', preventDefault() { prevented = true; }});
  assert.equal(prevented, false);
}
assert.equal(plays, 0);
document.keydown({target: {closest: () => null}, code: 'Space', preventDefault() { prevented = true; }});
assert.equal(plays, 1);
const key = (code, extra = {}) => {
  prevented = false;
  document.keydown({target: {closest: () => null}, code, preventDefault() { prevented = true; }, ...extra});
};
let selections = 0;
let queues = 0;
$('#queueOpen').click = () => queues++;
key('KeyQ'); assert.equal(queues, 1); assert.equal(prevented, true);
key('KeyQ', {repeat: true}); assert.equal(queues, 1);
$('#searchInput').select = () => { assert.equal(focus, '#searchInput'); selections++; };
key('KeyS'); assert.equal(selections, 1); assert.equal(prevented, true);
key('', {key: 's'}); assert.equal(selections, 2); assert.equal(prevented, true);
for (const flag of ['ctrlKey', 'metaKey', 'altKey', 'shiftKey', 'repeat', 'isComposing']) {
  key('KeyS', {[flag]: true}); assert.equal(prevented, false);
}
key('KeyP'); assert.equal(plays, 2); assert.equal(prevented, true);
key('KeyP', {repeat: true}); assert.equal(plays, 2);
key('KeyP', {ctrlKey: true}); assert.equal(prevented, false);
key('ArrowLeft'); assert.equal(audio.currentTime, 7.5); assert.equal(prevented, true);
key('', {key: 'ArrowRight', repeat: true}); assert.equal(audio.currentTime, 12.5);
audio.currentTime = 18;
key('ArrowRight'); assert.equal(audio.currentTime, 20);
audio.currentTime = 2;
key('ArrowLeft'); assert.equal(audio.currentTime, 0);
for (const duration of [NaN, Infinity, 0]) {
  audio.duration = duration;
  key('ArrowRight'); assert.equal(audio.currentTime, 0); assert.equal(prevented, false);
}
audio.duration = 20;
key('ArrowRight', {ctrlKey: true}); assert.equal(steps, 1); assert.equal(prevented, true);
assert.equal(audio.currentTime, 0);
key('ArrowLeft', {altKey: true}); assert.equal(steps, 1); assert.equal(prevented, false);
$('#volTrack').value = 98;
let inputs = 0;
$('#volTrack').dispatchEvent = event => { assert.equal(event.type, 'input'); inputs++; };
key('ArrowUp', {ctrlKey: true}); assert.equal($('#volTrack').value, 100);
$('#volTrack').value = 2;
key('ArrowDown', {ctrlKey: true}); assert.equal($('#volTrack').value, 0);
assert.equal(inputs, 2);
navigator.platform = 'MacIntel';
$('#hotkeysEnabled').change();
assert.equal(volume.title, '⌘+↑ ⌘+↓');
assert.equal(volume.attrs['aria-keyshortcuts'], 'Meta+ArrowUp Meta+ArrowDown');
key('ArrowLeft', {metaKey: true}); assert.equal(steps, 0);
key('ArrowRight', {ctrlKey: true}); assert.equal(steps, 0); assert.equal(prevented, false);
// 所有输入控件共用焦点判断，包括滑块、复选框和单选框。
navigator.platform = 'Win32';
for (const tag of ['input', 'textarea', 'select', 'dialog', 'contenteditable', 'menu']) {
  const target = {closest: selector => (tag === 'input' ? selector.split(',').includes('input') : selector.includes(tag)) ? {} : null};
  for (const code of ['KeyP', 'KeyS', 'KeyQ', 'Space', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown']) {
    for (const ctrlKey of [true, false]) {
      key(code, {target, ctrlKey});
      assert.equal(prevented, false, tag + ' ' + code);
    }
  }
}
assert.deepEqual([plays, selections, steps, inputs, audio.currentTime], [2, 2, 0, 2, 0]);
const beforeDisable = plays, beforeDisableSteps = steps;
$('#hotkeysEnabled').checked = false;
$('#hotkeysEnabled').change();
assert.equal(volume.title, '');
assert.equal(volume.attrs['aria-keyshortcuts'], undefined);
key('KeyS'); assert.equal(selections, 2); assert.equal(prevented, false);
key('KeyQ'); assert.equal(queues, 1); assert.equal(prevented, false);
key('KeyP'); assert.equal(plays, beforeDisable); assert.equal(prevented, false);
key('ArrowRight', {ctrlKey: true}); assert.equal(steps, beforeDisableSteps);
key('ArrowRight'); assert.equal(audio.currentTime, 0); assert.equal(prevented, false);
$('#hotkeysEnabled').checked = true;
$('#hotkeysEnabled').change();
assert.equal(volume.title, 'Ctrl+↑ Ctrl+↓');
assert.equal(volume.attrs['aria-keyshortcuts'], 'Control+ArrowUp Control+ArrowDown');
console.log('快捷键、工具提示、原生控件操作与歌词面板焦点恢复检查通过');

const menu = $('#trackMenu'), add = $('#queueAdd'), download = $('#trackDownload');
menu.firstElementChild = add;
menu.lastElementChild = download;
add.nextElementSibling = download;
download.previousElementSibling = add;
menu.style = {};
menu.offsetWidth = 154; menu.offsetHeight = 100;
const queued = [];
Object.assign(context, {window: {addEventListener() {}}, innerWidth: 600, innerHeight: 500,
  enqueue(token) { queued.push(token); return true; }, updatePlayerControls() {}, toast() {}});
vm.runInContext(code.slice(code.indexOf('const trackMenu ='), code.indexOf('/* playback + Web Audio')), context);
const open = token => {
  const button = $('#' + token);
  button.getBoundingClientRect = () => ({top: 440, bottom: 472, right: 400});
  context.bindTrackMenu(button, () => ({token, song_name: token}));
  button.onclick();
  assert.equal(button.attrs['aria-expanded'], 'true');
  assert.equal(focus, '#queueAdd');
  assert.equal(menu.style.top, '334px');
};
open('a');
menu.onkeydown({key: 'ArrowDown', target: add, ctrlKey: true, altKey: true, preventDefault: assert.fail});
assert.equal(focus, '#queueAdd');
menu.onkeydown({key: 'ArrowDown', target: add, preventDefault() {}});
assert.equal(focus, '#trackDownload');
menu.onkeydown({key: 'Escape', target: download, preventDefault() {}});
assert.equal(focus, '#a');
assert.equal($('#a').attrs['aria-expanded'], 'false');
open('b');
add.onclick();
assert.deepEqual(queued, ['b']);
assert.equal(focus, '#b');
assert.equal(menu.hidden, true);
open('c');
assert.equal(download.href, '/api/download/c');
download.onclick();
assert.equal(focus, '#c');
assert.deepEqual(queued, ['b']);
const playerMore = $('#playerMore');
playerMore.getBoundingClientRect = $('#a').getBoundingClientRect;
context.tracks = new Map(['song', 'episode'].map(token => [token, {token, song_name: token}]));
context.currentToken = null;
playerMore.onclick();
assert.equal(menu.hidden, true);
context.currentToken = 'song';
playerMore.onclick();
assert.equal(download.href, '/api/download/song');
add.onclick();
assert.equal(focus, '#playerMore');
assert.deepEqual(queued, ['b', 'song']);
context.currentToken = 'episode';
playerMore.onkeydown({key: 'ArrowUp', preventDefault() {}});
assert.equal(focus, '#trackDownload');
assert.equal(download.href, '/api/download/episode');
menu.onkeydown({key: 'Escape', target: download, preventDefault() {}});
assert.equal(focus, '#playerMore');
assert.equal(playerMore.attrs['aria-expanded'], 'false');
console.log('更多菜单键盘导航、焦点恢复、添加和下载目标检查通过');
