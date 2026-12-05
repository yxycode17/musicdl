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
const context = vm.createContext({$, document, step() {}});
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
console.log('原生控件键盘操作与歌词面板焦点恢复检查通过');
