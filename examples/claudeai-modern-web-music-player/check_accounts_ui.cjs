// node check_accounts_ui.cjs：验证真实前端账号代码的保存、清除与扫码状态流程。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const elements = new Map(), calls = [], timers = [];
const el = id => {
  if (!elements.has(id)) elements.set(id, {
    id, value: '', hidden: false,
    addEventListener(type, fn) { this[type] = fn; },
    setAttribute() {}, removeAttribute(name) { delete this[name]; },
    showModal() { this.open = true; }, close() { this.open = false; },
    querySelectorAll() { return []; },
  });
  return elements.get(id);
};
el('accountSource').value = 'XimalayaMusicClient';
const statuses = {};
const context = vm.createContext({
  document: {getElementById: el}, setTimeout: fn => { timers.push(fn); return timers.length; }, clearTimeout() {},
  fetch: async (url, options) => {
    const data = options?.body && JSON.parse(options.body);
    calls.push({url, data, options});
    let result = {};
    if (!data) result = {csrf_token: 'test-csrf', accounts: statuses};
    else {
      assert.equal(options.headers['X-MusicDL-Account-Token'], 'test-csrf');
      if (url.endsWith('/qr')) result = {id: 'qr-test', image: 'data:image/png;base64,cG5n'};
      else if (url.endsWith('/qr/check')) result = {state: data.cancel ? 'expired' : 'saved'};
      else {
        const source = url.split('/').at(-1);
        statuses[source] = {configured: data.action !== 'clear', saved_at: 1};
        result = {message: '已保存，请重新搜索'};
      }
    }
    return {ok: true, json: async () => result};
  },
});
vm.runInContext(fs.readFileSync(require('node:path').join(__dirname, 'static/accounts.js'), 'utf8'), context);
(async () => {
  await el('accountsOpen').click();
  assert.equal(el('accountsDialog').open, true);
  assert.equal(el('accountQrStart').hidden, false);
  el('accountSource').value = 'LizhiMusicClient';
  el('accountSource').change();
  el('accountCookies').value = 'session=sample';
  await el('accountCookieForm').submit({preventDefault() {}});
  assert.equal(el('accountCookies').value, '');
  assert.match(el('accountState').textContent, /已保存凭据/);
  await el('accountClear').click();
  assert.match(el('accountState').textContent, /未保存账号/);
  el('accountSource').value = 'QingtingMusicClient';
  el('accountSource').change();
  assert.equal(el('accountPasswordForm').hidden, false);
  el('accountPhone').value = 'phone'; el('accountPassword').value = 'password';
  const saving = el('accountPasswordForm').submit({preventDefault() {}});
  assert.equal(el('accountPassword').value, '');
  await saving;
  el('accountSource').value = 'ITunesMusicClient';
  el('accountSource').change();
  assert.equal(el('accountControls').hidden, true);
  el('accountSource').value = 'XimalayaMusicClient';
  el('accountSource').change();
  await el('accountQrStart').click();
  assert.equal(el('accountQrPanel').hidden, false);
  await timers.pop()();
  assert.match(el('accountMessage').textContent, /登录已保存/);
  assert.equal(el('accountQrPanel').hidden, true);
  console.log('账号对话框、平台切换、凭据输入清空、清除与扫码流程检查通过');
})().catch(error => { console.error(error); process.exitCode = 1; });
