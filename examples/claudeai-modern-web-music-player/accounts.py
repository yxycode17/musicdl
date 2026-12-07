"""共用平台凭据：原子保存到数据目录，只向网页返回配置状态。"""
import base64
import importlib.util
import json
import os
from pathlib import Path
import secrets
import tempfile
import threading
import time
from urllib.parse import urlsplit

from flask import jsonify, request
from musicdl.modules.utils import cookies2dict


ACCOUNT_SOURCES = ('XimalayaMusicClient', 'QingtingMusicClient', 'LizhiMusicClient', 'LRTSMusicClient')


def parse_cookies(value, source=None):
    if isinstance(value, str) and value.strip().startswith('{'):
        value = json.loads(value)
    cookies = cookies2dict(value)
    if not cookies or not isinstance(cookies, dict) or len(cookies) > 200:
        raise ValueError('请输入有效的 Cookie 字符串或 JSON 对象')
    result = {}
    for key, val in cookies.items():
        if not isinstance(key, str) or not key or any(c in key for c in '\r\n;=') or not isinstance(val, (str, int)):
            raise ValueError('Cookie 格式无效')
        val = str(val)
        if any(c in val for c in '\r\n'):
            raise ValueError('Cookie 格式无效')
        result[key] = val
    if len(json.dumps(result).encode()) > 32768:
        raise ValueError('Cookie 内容过长')
    if source == 'QingtingMusicClient' and (not result.get('qingting_id') or not (result.get('access_token') or result.get('refresh_token'))):
        raise ValueError('蜻蜓凭据需要 qingting_id 和 access_token 或 refresh_token')
    return result


class AccountClientLog:
    # 上游库会把带令牌的请求 URL 写进文件；账号平台不记录其详细日志。
    def debug(self, *args, **kwargs):
        pass
    info = warning = error = debug


class AccountStore:
    def __init__(self, data_dir):
        self.path = Path(data_dir) / 'accounts' / 'accounts.json'
        self.lock = threading.Lock()
        try:
            self.data = json.loads(self.path.read_text(encoding='utf-8')) if self.path.exists() else {}
            if not isinstance(self.data, dict):
                raise ValueError()
            for source, record in self.data.items():
                if source not in ACCOUNT_SOURCES or not isinstance(record, dict):
                    raise ValueError()
                parse_cookies(record['cookies'], source)
        except (ValueError, KeyError, TypeError):
            raise RuntimeError('账号配置文件损坏，请恢复备份；未覆盖原文件') from None

    def cookies(self, source):
        with self.lock:
            return dict(self.data.get(source, {}).get('cookies', {}))

    def status(self):
        with self.lock:
            return {source: {'configured': source in self.data,
                             'method': self.data.get(source, {}).get('method', ''),
                             'saved_at': self.data.get(source, {}).get('saved_at')}
                    for source in ACCOUNT_SOURCES}

    def save(self, source, cookies=None, method='cookie'):
        if source not in ACCOUNT_SOURCES:
            raise ValueError('平台不支持账号配置')
        cookies = parse_cookies(cookies, source) if cookies is not None else None
        with self.lock:
            data = dict(self.data)
            if cookies is None:
                data.pop(source, None)
            else:
                data[source] = {'cookies': cookies, 'method': method, 'saved_at': int(time.time())}
            self.path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
            fd, temp = tempfile.mkstemp(prefix='accounts-', suffix='.tmp', dir=self.path.parent)
            try:
                with os.fdopen(fd, 'w', encoding='utf-8') as fp:
                    json.dump(data, fp, ensure_ascii=False)
                    fp.flush()
                    os.fsync(fp.fileno())
                os.replace(temp, self.path)
                self.data = data
            finally:
                if os.path.exists(temp):
                    os.unlink(temp)


def login_script(name):
    # 本地脚本位于项目 scripts，镜像中保留相同目录结构。
    path = next((parent / 'scripts' / f'{name}.py' for parent in Path(__file__).resolve().parents
                 if (parent / 'scripts' / f'{name}.py').is_file()), None)
    if path is None:
        raise RuntimeError('镜像中缺少登录脚本')
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def register_account_routes(app, store, changed):
    csrf = secrets.token_urlsafe(32)
    qr_lock = threading.Lock()
    pending = {}  # ponytail: 共用一个待扫码任务；需要并行账号登录时再按会话拆分。

    @app.before_request
    def protect_accounts():
        if not request.path.startswith('/api/accounts'):
            return
        if request.method != 'GET':
            origin = request.headers.get('Origin')
            if origin and urlsplit(origin).netloc != request.host:
                return jsonify(error='请从当前网页操作账号'), 403
            if not secrets.compare_digest(request.headers.get('X-MusicDL-Account-Token', ''), csrf):
                return jsonify(error='请重新打开平台账号设置后重试'), 403
            if not request.is_json or (request.content_length or 0) > 65536:
                return jsonify(error='账号请求格式无效或内容过大'), 400

    @app.after_request
    def no_account_cache(response):
        if request.path.startswith('/api/accounts'):
            response.headers['Cache-Control'] = 'no-store'
        return response

    @app.get('/api/accounts')
    def account_status():
        return jsonify(accounts=store.status(), csrf_token=csrf)

    def persist(source, cookies, method='cookie'):
        store.save(source, cookies, method)
        changed(source)
        return jsonify(ok=True, message='已保存，请重新搜索以使用新登录状态')

    @app.post('/api/accounts/<source>')
    def account_save(source):
        if source not in ACCOUNT_SOURCES:
            return jsonify(error='平台不支持账号配置'), 400
        data = request.get_json(silent=True)
        if not isinstance(data, dict):
            return jsonify(error='请求格式无效'), 400
        try:
            if data.get('action') == 'clear':
                with qr_lock:
                    if source == 'XimalayaMusicClient' and pending:
                        pending['client'].session.close()
                        pending.clear()
                return persist(source, None)
            if data.get('action') == 'password' and source == 'QingtingMusicClient':
                if not isinstance(data.get('username'), str) or not isinstance(data.get('password'), str) or not data['username'] or not data['password']:
                    return jsonify(error='请输入手机号和密码'), 400
                cookies = login_script('build_cookies_for_qingtingfm').buildqingtingfmcookies(data['username'], data['password'])
                return persist(source, cookies, 'password')
            if data.get('action') != 'cookie':
                return jsonify(error='不支持的账号操作'), 400
            return persist(source, parse_cookies(data.get('cookies')))
        except OSError:
            return jsonify(error='账号操作未完成，请检查数据目录写入权限或平台网络连接'), 502
        except Exception:
            # 不回传平台异常正文，其中可能包含密码或令牌。
            return jsonify(error='保存或登录失败，请检查凭据格式、账号或平台验证要求'), 400

    @app.post('/api/accounts/ximalaya/qr')
    def qr_start():
        try:
            with qr_lock:
                if pending:
                    pending['client'].session.close()
                    pending.clear()
                client = login_script('build_cookies_for_ximalaya').XimalayaLogin()
                try:
                    qr_id, image = client.createqrcode()
                except Exception:
                    client.session.close()
                    raise
                login_id = secrets.token_hex(16)
                pending.update(id=login_id, qr_id=qr_id, client=client, expires=time.time() + 180)
            return jsonify(id=login_id, image='data:image/png;base64,' + base64.b64encode(image).decode())
        except Exception:
            return jsonify(error='二维码生成失败，请稍后重试或导入 Cookie'), 502

    @app.post('/api/accounts/ximalaya/qr/check')
    def qr_check():
        data = request.get_json(silent=True)
        if not isinstance(data, dict):
            return jsonify(error='请求格式无效'), 400
        with qr_lock:
            if not pending or data.get('id') != pending['id']:
                return jsonify(state='expired')
            if time.time() >= pending['expires'] or data.get('cancel'):
                pending['client'].session.close()
                pending.clear()
                return jsonify(state='expired')
            try:
                client = pending['client']
                result = client.checkqrcode(pending['qr_id'])
                cookies = client.session.cookies.get_dict()
                if result.get('ret') == 0 and cookies.get('1&_token'):
                    store.save('XimalayaMusicClient', cookies, 'qr')
                    changed('XimalayaMusicClient')
                    client.session.close()
                    pending.clear()
                    return jsonify(state='saved')
                return jsonify(state='waiting')
            except Exception:
                return jsonify(error='扫码状态查询或凭据保存失败，请重试并检查数据目录权限'), 502
