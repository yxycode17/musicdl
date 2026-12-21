// node check_search_pages.cjs：音乐和有声搜索自动补页、去重与静默完成。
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
  function results(session, first, last) {
    for (let i = first; i <= last; i++) {
      session.emit('result', {token: 'token' + i, identifier: 'id' + i, source: 'source', kind: 'track'});
    }
  }
  results(sessions[0], 1, 8);
  assert.doesNotMatch($('#searchStatus').innerHTML, /已找到|共|8/);
  assert.equal($('#searchAnnouncement').textContent, '', '搜索过程中不能逐条通知');
  $('#searchInput').value = '修改输入但未提交';
  sessions[0].emit('done');
  assert.match(sessions[1].url, /page=2/);
  assert.match(sessions[1].url, new RegExp(encodeURIComponent('骗子')));
  results(sessions[1], 8, 20);
  sessions[1].emit('done');
  assert.equal(context.searchResults.length, 20);
  assert.equal(context.searchResults[8].identifier, 'id9');
  assert.equal($('#searchAnnouncement').textContent, '');
  assert.equal($('#searchStatus').hidden, true);
  assert.equal($('#loadMoreArea').hidden, false);
  context.runSearch(true);
  assert.match(sessions[2].url, /page=3/);
  results(sessions[2], 21, 25);
  sessions[2].emit('done');
  sessions[3].emit('done');
  assert.equal(context.searchResults.length, 25);
  assert.equal($('#searchAnnouncement').textContent, '');
  assert.equal($('#searchStatus').hidden, true);
  assert.equal($('#loadMoreArea').hidden, true);
  context.runSearch();
  sessions[4].emit('done');
  assert.equal($('#searchAnnouncement').textContent, '没有找到可用结果');
  assert.equal($('#loadMoreArea').hidden, true);
  context.runSearch();
  for (let i = 5; i < 8; i++) {
    results(sessions[i], i, i);
    sessions[i].emit('done');
  }
  assert.equal(sessions.length, 8);
  assert.equal($('#loadMoreArea').hidden, false);
  context.activeSources = () => ['ITunesMusicClient'];
  context.runSearch();
  results(sessions[8], 1, 3);
  sessions[8].emit('done');
  assert.equal(sessions.length, 9);
  assert.equal($('#loadMoreArea').hidden, true);
}
console.log('音乐和有声补页、去重、空结果及静默完成检查通过');
