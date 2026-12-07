// node check_search_restore.cjs：返回专辑前的搜索列表，返回时保留结果与滚动位置。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const code = fs.readFileSync(require('node:path').join(__dirname, 'static/app.js'), 'utf8');
const snapshotCode = code.split('/* search snapshot */')[1].split('/* end search snapshot */')[0];
let cached = null;
const elements = new Map(), rows = [];
const $ = id => {
  if (!elements.has(id)) elements.set(id, {value: '', setAttribute() {}, focus() {}});
  return elements.get(id);
};
$('#searchInput').value = '红楼';
const original = [{token: 'album1', kind: 'album'}, {token: 'episode1', kind: 'track'}];
const context = vm.createContext({
  $, searchResults: original, searchScroll: 250, searchRequest: null, queue: [], tracks: new Map(),
  document: {querySelector: () => ({value: 'audio'})},
  sessionStorage: {setItem: (_, value) => { cached = value; }, getItem: () => cached},
  addRow: track => rows.push(track), syncBatchSelection() {}, syncLoadMore() {}, updatePlayerControls() {}, setStatus() {},
});
vm.runInContext(snapshotCode, context);
context.restoreSearchResults();
assert.equal(rows.length, 2);
assert.equal(context.queue.length, 0);
assert.equal($('#mainContent').scrollTop, 250);
assert.equal($('#resultsHead').hidden, false);
console.log('专辑返回搜索列表与滚动位置恢复，且不自动加入播放队列检查通过');
