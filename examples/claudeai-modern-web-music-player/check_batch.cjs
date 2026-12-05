// 运行：node check_batch.cjs；验证实际批量选择代码，不触发网络下载。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const code = fs.readFileSync(path.join(__dirname, 'static/app.js'), 'utf8');
const elements = new Map();
const $ = id => {
  if (!elements.has(id)) elements.set(id, {addEventListener(type, fn) { this[type] = fn; }});
  return elements.get(id);
};
let category = 'audio', boxes = [];
const document = {
  querySelector: () => ({value: category}),
  querySelectorAll: selector => selector.endsWith(':checked') ? boxes.filter(b => b.checked) : boxes,
};
const timers = [];
let progressState = {state: 'done', total: 2, processed: 2, received: 2048, failed: 0};
const context = vm.createContext({$, document, activeAlbumToken: 'album1', crypto: require('node:crypto').webcrypto,
  setTimeout: fn => timers.push(fn), fetch: async () => ({ok: true, status: 200, json: async () => progressState})});
vm.runInContext(code.split('/* batch downloads */')[1].split('/* end batch downloads */')[0], context);
const sync = () => vm.runInContext('syncBatchSelection()', context);
const box = () => ({checked: false});
const submit = () => {
  let prevented = false;
  $('#batchForm').submit({preventDefault() { prevented = true; }});
  return prevented;
};
sync();
assert.equal($('#downloadSelected').disabled, true);
boxes = [box(1), box(2)];
$('#selectAllEpisodes').change({target: {checked: true}});
assert.equal($('#downloadSelected').textContent, '下载所选 ZIP（2）');
assert.equal($('#selectAllEpisodes').checked, true);
boxes.push(box(3)); // 全选仅涵盖当时已显示的结果，新增单集不自动加入。
sync();
assert.equal($('#selectAllEpisodes').indeterminate, true);
assert.equal(submit(), false);
assert.match($('#batchStatus').textContent, /打包 2 集/);
category = 'music';
sync();
assert.equal($('#batchBar').hidden, true);
assert.equal(submit(), true);
category = 'audio';
context.activeAlbumToken = null;
sync();
assert.equal($('#batchBar').hidden, true);
assert.equal(submit(), true);
context.activeAlbumToken = 'album1';
boxes = [];
sync();
assert.equal($('#selectAllEpisodes').checked, false);
assert.equal($('#selectAllEpisodes').indeterminate, false);
assert.equal($('#downloadSelected').disabled, true);
assert.equal(submit(), true);
boxes = Array.from({length: 501}, () => ({checked: true}));
sync();
assert.equal($('#downloadSelected').disabled, true);
assert.equal(submit(), true);
console.log('批量选择、全选、新结果及分类隔离检查通过');
timers.shift()().then(() => {
  assert.match($('#batchDetails').textContent, /ZIP 已生成/);
  assert.equal($('#batchProgress').value, 2);
  assert.equal(vm.runInContext('batchRunning', context), false);
  assert.match($('#batchId').value, /^[0-9a-f]{32}$/);
  console.log('批量进度完成与按钮恢复检查通过');
}).catch(error => { console.error(error); process.exitCode = 1; });
