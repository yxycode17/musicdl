// node check_search_pages.cjs：两类搜索追加、去重、无结果及完成时通知。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const code = fs.readFileSync(require('node:path').join(__dirname, 'static/app.js'), 'utf8');
for (const category of ['music', 'audio']) {
  const elements = new Map();
  const $ = id => {
    if (!elements.has(id)) elements.set(id, {value: '骗子', textContent: '', addEventListener() {}, querySelector: name => $(id + name)});
    return elements.get(id);
  };
  const sessions = [];
  class EventSource {
    constructor(url) { this.url = url; this.events = {}; sessions.push(this); }
    addEventListener(name, callback) { this.events[name] = callback; }
    close() {}
    emit(name, value) { this.events[name]({data: JSON.stringify(value)}); }
  }
  const context = vm.createContext({$, EventSource, searchResults: [], searchRequest: null, searchES: null,
    searchScroll: 0, activeAlbumToken: null, tracks: new Map(), queue: [],
    document: {querySelector: () => ({value: category})},
    activeSources: () => [category === 'music' ? 'QQMusicClient' : 'XimalayaMusicClient'],
    closeAlbumView() {}, saveSearchResults() {}, syncBatchSelection() {}, addRow() {}, toast() {},
  });
  vm.runInContext(code.slice(code.indexOf('function syncLoadMore()'), code.indexOf('/* batch downloads */')), context);
  context.runSearch();
  assert.equal($('#searchStatus').hidden, false);
  const track = {token: 'one', identifier: 'id1', source: 'source', kind: 'track'};
  sessions[0].emit('result', track);
  assert.equal($('#searchAnnouncement').textContent, '', '搜索过程中不能逐条通知');
  sessions[0].emit('done');
  assert.match($('#searchAnnouncement').textContent, /搜索完成，共 1/);
  assert.equal($('#loadMoreArea').hidden, false);
  $('#searchInput').value = '修改输入但未提交';
  context.runSearch(true);
  assert.match(sessions[1].url, /page=2/);
  assert.match(sessions[1].url, new RegExp(encodeURIComponent('骗子')));
  sessions[1].emit('result', {...track, token: 'duplicate'});
  sessions[1].emit('result', {...track, identifier: 'id2', token: 'two'});
  assert.equal($('#searchAnnouncement').textContent, '');
  sessions[1].emit('done');
  assert.equal(context.searchResults.length, 2);
  context.runSearch(true);
  sessions[2].emit('done');
  assert.equal($('#loadMoreArea').hidden, true);
  context.runSearch();
  sessions[3].emit('done');
  assert.equal($('#loadMoreArea').hidden, true);
  context.setStatus(false, '');
  assert.equal($('#searchStatus').hidden, true);
  context.setStatus(false, '共 2 条');
  assert.equal($('#searchStatus').hidden, false);
}
console.log('音乐和有声翻页、追加去重、空结果隐藏及完成通知检查通过');
