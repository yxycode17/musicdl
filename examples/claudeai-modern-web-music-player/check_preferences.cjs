// node check_preferences.cjs：验证分类和平台选择在页面重载后恢复。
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
vm.runInContext(code.slice(code.indexOf('function readSearchPreferences()'), code.indexOf('function activeSources()')), context);
(async () => {
  await context.loadSources();
  assert.deepEqual(boxes.map(box => box.checked), [true, true, true]);
  boxes[0].checked = false;
  boxes[2].checked = false;
  boxes[2].change();
  assert.equal(JSON.parse(saved).category, 'audio');
  boxes = [];
  await context.loadSources();
  assert.deepEqual(boxes.map(box => box.checked), [false, true, false]);
  category = 'music';
  context.saveSearchPreferences();
  assert.equal(context.readSearchPreferences().category, 'music');
  assert.deepEqual(JSON.parse(saved).platforms, {qq: false, xi: true, lizhi: false});
  saved = 'invalid';
  boxes = [];
  await context.loadSources();
  assert.deepEqual(boxes.map(box => box.checked), [true, true, true]);
  context.localStorage.setItem = () => { throw Error('存储不可用'); };
  context.saveSearchPreferences();
  console.log('分类、两类平台勾选恢复及存储不可用检查通过');
})().catch(error => { console.error(error); process.exitCode = 1; });
