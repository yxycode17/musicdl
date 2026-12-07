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
    focus() { focus = id; }, click() { plays++; },
    addEventListener(type, fn) { this[type] = fn; },
  });
  return elements.get(id);
};
const document = {addEventListener(type, fn) { this[type] = fn; }};
let steps = 0;
const navigator = {platform: 'Win32'};
const context = vm.createContext({$, document, navigator, Event, step(dir) { steps += dir; }});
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
vm.runInContext(code.slice(code.indexOf("document.addEventListener('keydown'"), code.lastIndexOf('updatePlayerControls();')), context);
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
key('KeyP'); assert.equal(plays, 2); assert.equal(prevented, true);
key('KeyP', {repeat: true}); assert.equal(plays, 2);
key('KeyP', {ctrlKey: true}); assert.equal(prevented, false);
key('ArrowRight', {ctrlKey: true}); assert.equal(steps, 1); assert.equal(prevented, true);
key('ArrowLeft', {altKey: true}); assert.equal(steps, 1); assert.equal(prevented, false);
$('#volTrack').value = 98;
let inputs = 0;
$('#volTrack').dispatchEvent = event => { assert.equal(event.type, 'input'); inputs++; };
key('ArrowUp', {ctrlKey: true}); assert.equal($('#volTrack').value, 100);
$('#volTrack').value = 2;
key('ArrowDown', {ctrlKey: true}); assert.equal($('#volTrack').value, 0);
assert.equal(inputs, 2);
navigator.platform = 'MacIntel';
key('ArrowLeft', {metaKey: true}); assert.equal(steps, 0);
key('ArrowRight', {ctrlKey: true}); assert.equal(steps, 0); assert.equal(prevented, false);
// 焦点模式停在复选框、单选框和滑块时应继续处理快捷键；空格保留原生行为。
navigator.platform = 'Win32';
for (const type of ['checkbox', 'radio', 'range']) {
  const target = {closest(selector) {
    const inputSelector = selector.split(',').find(part => part.startsWith('input'));
    return inputSelector && !inputSelector.includes(`:not([type="${type}"])`) ? this : null;
  }};
  const before = plays;
  key('', {key: 'p', target}); assert.equal(plays, before + 1); assert.equal(prevented, true);
  key('', {key: ' ', target}); assert.equal(plays, before + 1); assert.equal(prevented, false);
  const previousSteps = steps;
  key('', {key: 'ArrowRight', ctrlKey: true, target}); assert.equal(steps, previousSteps + 1);
}
for (const tag of ['input', 'textarea', 'select', 'dialog']) {
  const before = plays;
  key('', {key: 'p', target: {closest: selector => selector.includes(tag) ? {} : null}});
  assert.equal(plays, before); assert.equal(prevented, false);
}
const beforeDisable = plays, beforeDisableSteps = steps;
$('#hotkeysEnabled').checked = false;
key('KeyP'); assert.equal(plays, beforeDisable); assert.equal(prevented, false);
key('ArrowRight', {ctrlKey: true}); assert.equal(steps, beforeDisableSteps);
console.log('原生控件键盘操作与歌词面板焦点恢复检查通过');
