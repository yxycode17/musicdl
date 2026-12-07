'use strict';
(() => {
  const el = id => document.getElementById(id);
  const dialog = el('accountsDialog');
  let csrf = '', statuses = {}, qrId = null, timer = null;
  const message = text => { el('accountMessage').textContent = text; };
  const busy = value => {
    dialog.setAttribute('aria-busy', String(value));
    dialog.querySelectorAll('button,select').forEach(button => {
      if (button.id !== 'accountsClose') button.disabled = value;
    });
  };
  async function api(path = '', data) {
    const response = await fetch(`/api/accounts${path}`, data === undefined ? {cache: 'no-store'} : {
      method: 'POST', headers: {'Content-Type': 'application/json', 'X-MusicDL-Account-Token': csrf}, body: JSON.stringify(data),
    });
    const result = await response.json();
    if (!response.ok) throw Error(result.error || '账号操作失败');
    return result;
  }
  function render() {
    const source = el('accountSource').value, status = statuses[source];
    const isPodcast = source === 'ITunesMusicClient';
    el('accountControls').hidden = isPodcast;
    el('accountQrStart').hidden = source !== 'XimalayaMusicClient';
    el('accountPasswordForm').hidden = source !== 'QingtingMusicClient';
    el('accountState').textContent = isPodcast ? '公开播客，无需登录。' : status?.configured
      ? `已保存凭据（${new Date(status.saved_at * 1000).toLocaleString()}），有效性待验证。`
      : '未保存账号，使用匿名访问。';
  }
  async function refresh() {
    const result = await api();
    csrf = result.csrf_token;
    statuses = result.accounts;
    render();
  }
  function stopQr() {
    clearTimeout(timer);
    const old = qrId;
    qrId = null;
    el('accountQrPanel').hidden = true;
    el('accountQrImage').removeAttribute('src');
    if (old) api('/ximalaya/qr/check', {id: old, cancel: true}).catch(() => {});
  }
  async function save(data) {
    stopQr();
    busy(true);
    const source = el('accountSource').value;
    try {
      const result = await api(`/${source}`, data);
      el('accountCookies').value = '';
      await refresh();
      message(data.action === 'clear' ? '账号已清除，请重新搜索。现有下载不受影响。' : result.message);
    } catch (error) { message(error.message); }
    finally { el('accountPassword').value = ''; busy(false); }
  }
  el('accountsOpen').addEventListener('click', async () => {
    dialog.showModal();
    message('正在读取账号状态…');
    busy(true);
    try { await refresh(); message(''); }
    catch (error) { message(error.message); }
    finally { busy(false); }
  });
  el('accountsClose').addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => {
    stopQr();
    el('accountCookies').value = el('accountPassword').value = el('accountPhone').value = '';
  });
  el('accountSource').addEventListener('change', () => {
    stopQr();
    el('accountCookies').value = el('accountPassword').value = el('accountPhone').value = '';
    message('');
    render();
  });
  el('accountCookieForm').addEventListener('submit', event => {
    event.preventDefault();
    return save({action: 'cookie', cookies: el('accountCookies').value});
  });
  el('accountPasswordForm').addEventListener('submit', event => {
    event.preventDefault();
    const saving = save({action: 'password', username: el('accountPhone').value.trim(), password: el('accountPassword').value});
    el('accountPassword').value = '';
    return saving;
  });
  el('accountClear').addEventListener('click', () => save({action: 'clear'}));
  el('accountQrStart').addEventListener('click', async () => {
    stopQr();
    busy(true);
    message('正在生成二维码…');
    try {
      const result = await api('/ximalaya/qr', {});
      qrId = result.id;
      if (!dialog.open) { stopQr(); return; }
      el('accountQrImage').src = result.image;
      el('accountQrPanel').hidden = false;
      message('请用喜马拉雅 App 扫码确认登录。');
      const id = qrId;
      const poll = async () => {
        if (qrId !== id || !dialog.open) return;
        try {
          const result = await api('/ximalaya/qr/check', {id});
          if (qrId !== id || !dialog.open) return;
          if (result.state === 'saved') {
            stopQr();
            await refresh();
            message('登录已保存，请重新搜索。');
            return;
          }
          if (result.state === 'expired') { stopQr(); message('二维码已失效，请重新生成。'); return; }
          timer = setTimeout(poll, 2000);
        } catch (error) { stopQr(); message(error.message); }
      };
      timer = setTimeout(poll, 2000);
    } catch (error) { message(error.message); }
    finally { busy(false); }
  });
})();
