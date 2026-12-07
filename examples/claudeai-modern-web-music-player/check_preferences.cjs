// node check_preferences.cjs：验证新页面只采用默认平台，不读取旧选择。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const code = fs.readFileSync(require('node:path').join(__dirname, 'static/app.js'), 'utf8');
let saved = null, category = 'audio', boxes = [];
const rows = new Map(['#musicSources', '#audioSources'].map(id => [id, {appendChild() {}}]));
const platformList = [
  {id: 'qq', group: 'music', default: true},
  {id: 'xi', group: 'audio', default: true},
  {id: 'lizhi', group: 'audio', default: true},
];
const context = vm.createContext({
  sources: [], $: id => rows.get(id),
  fetch: async () => ({json: async () => platformList}),
  localStorage: {getItem: () => saved, setItem: (_, value) => { saved = value; }},
  document: {
    querySelector: () => ({value: category}),
    querySelectorAll: () => boxes,
    createElement(tag) {
      const element = {append() {}, addEventListener(type, callback) { this[type] = callback; }};
      if (tag === 'input') boxes.push(element);
      return element;
    },
  },
});
vm.runInContext(code.slice(code.indexOf('async function loadSources()'), code.indexOf('function activeSources()')), context);
(async () => {
  await context.loadSources();
  assert.deepEqual(boxes.map(box => box.checked), [true, true, true]);
  boxes[0].checked = false;
  boxes[2].checked = false;
  assert.deepEqual(boxes.map(box => box.checked), [false, true, false]);
  boxes = [];
  await context.loadSources();
  assert.deepEqual(boxes.map(box => box.checked), [true, true, true]);
  assert.equal(code.includes('musicdl.searchPreferences'), false);
  assert.equal(code.includes('musicdl.searchResults'), false);
  assert.equal(code.includes("match ? 'audio' : 'music'"), true);
  console.log('新页面默认分类与平台、当前页面选择保留检查通过');
})().catch(error => { console.error(error); process.exitCode = 1; });
