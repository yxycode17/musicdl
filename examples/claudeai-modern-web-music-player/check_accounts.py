"""验证凭据持久化、账号隔离、原子保存和登录流程；不连接真实账号。"""
import json
import os
from pathlib import Path
import tempfile
from types import SimpleNamespace
from unittest.mock import Mock, patch

from flask import Flask
import requests
import accounts
import app as web


with tempfile.TemporaryDirectory() as directory:
    store = accounts.AccountStore(directory)
    changed = Mock()
    app = Flask(__name__)
    accounts.register_account_routes(app, store, changed)
    client = app.test_client()
    status = client.get('/api/accounts')
    token = status.json['csrf_token']
    headers = {'X-MusicDL-Account-Token': token}
    assert status.headers['Cache-Control'] == 'no-store'
    assert client.post('/api/accounts/LizhiMusicClient', json={'action': 'clear'}).status_code == 403
    assert client.post('/api/accounts/LizhiMusicClient', json={'action': 'clear'}, headers={**headers, 'Origin': 'https://other.example'}).status_code == 403
    secret = 'account-test-secret'
    for source in accounts.ACCOUNT_SOURCES:
        cookies = {'qingting_id': '123', 'access_token': secret} if source == 'QingtingMusicClient' else {'session': secret}
        response = client.post(f'/api/accounts/{source}', json={'action': 'cookie', 'cookies': cookies}, headers=headers)
        assert response.status_code == 200
        assert secret not in response.text and secret not in client.get('/api/accounts').text
    restarted = accounts.AccountStore(directory)
    assert restarted.cookies('LizhiMusicClient') == {'session': secret}
    assert not restarted.cookies('ITunesMusicClient')
    if os.name != 'nt':
        assert store.path.stat().st_mode & 0o777 == 0o600
    with patch.object(accounts.os, 'replace', side_effect=OSError('disk failure')):
        response = client.post('/api/accounts/LizhiMusicClient', json={'action': 'clear'}, headers=headers)
        assert response.status_code == 502
        assert store.cookies('LizhiMusicClient') == {'session': secret}
        assert accounts.AccountStore(directory).cookies('LizhiMusicClient') == {'session': secret}
        assert list(store.path.parent.glob('*.tmp')) == []
    for cookies in ('', '{}', 'not-a-cookie', {'session': 'bad\r\nheader'}, ['a']):
        response = client.post('/api/accounts/LizhiMusicClient', json={'action': 'cookie', 'cookies': cookies}, headers=headers)
        assert response.status_code == 400
    assert client.post('/api/accounts/ITunesMusicClient', json={'action': 'cookie', 'cookies': 'a=b'}, headers=headers).status_code == 400
    assert client.post('/api/accounts/LizhiMusicClient', json={'action': 'clear'}, headers=headers).status_code == 200
    assert not accounts.AccountStore(directory).cookies('LizhiMusicClient')
    assert accounts.AccountStore(directory).cookies('LRTSMusicClient')

    login = Mock()
    login.createqrcode.return_value = ('remote-qr', b'png')
    login.checkqrcode.return_value = {'ret': 0}
    login.session.cookies = requests.cookies.cookiejar_from_dict({'1&_token': secret})
    with patch.object(accounts, 'login_script', return_value=SimpleNamespace(XimalayaLogin=lambda: login)):
        qr = client.post('/api/accounts/ximalaya/qr', json={}, headers=headers).json
        assert qr['image'].startswith('data:image/png;base64,')
        done = client.post('/api/accounts/ximalaya/qr/check', json={'id': qr['id']}, headers=headers)
        assert done.json == {'state': 'saved'} and secret not in done.text
        assert accounts.AccountStore(directory).cookies('XimalayaMusicClient') == {'1&_token': secret}
        assert client.post('/api/accounts/ximalaya/qr/check', json={'id': qr['id']}, headers=headers).json['state'] == 'expired'
    password_login = Mock(return_value={'access_token': secret, 'qingting_id': '123', 'refresh_token': secret})
    with patch.object(accounts, 'login_script', return_value=SimpleNamespace(buildqingtingfmcookies=password_login)):
        response = client.post('/api/accounts/QingtingMusicClient', json={'action': 'password', 'username': 'phone-test', 'password': 'password-test'}, headers=headers)
        assert response.status_code == 200
        assert 'password-test' not in store.path.read_text(encoding='utf-8')
        assert 'phone-test' not in store.path.read_text(encoding='utf-8')
        password_login.assert_called_once_with('phone-test', 'password-test')
    with patch.object(web, 'ACCOUNTS', store), patch.object(web.musicdl, 'MusicClient') as constructor:
        manager = web.ClientManager()
        manager._build()
        cfg = constructor.call_args.kwargs['init_music_clients_cfg']
        for source in accounts.ACCOUNT_SOURCES:
            assert isinstance(cfg[source]['logger_handle'], accounts.AccountClientLog)
            for key in ('default_search_cookies', 'default_parse_cookies', 'default_download_cookies'):
                assert cfg[source][key] == store.cookies(source)
        assert not cfg['QQMusicClient']['default_search_cookies']
    with patch.object(web.MANAGER, 'reset') as reset, patch.object(web.REGISTRY, 'clear_source') as clear:
        web.account_changed('LRTSMusicClient')
        reset.assert_called_once()
        clear.assert_called_once_with('LRTSMusicClient')
    store.path.write_text('broken', encoding='utf-8')
    try:
        accounts.AccountStore(directory)
        raise AssertionError('损坏文件不得静默覆盖')
    except RuntimeError:
        assert store.path.read_text(encoding='utf-8') == 'broken'
print('账号持久化、清除隔离、原子写入、扫码与密码登录、请求保护和客户端配置检查通过')
