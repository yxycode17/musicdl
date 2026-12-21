'''
Function:
    A modern web-based music search / download / player powered by musicdl.

    多平台并行搜索，通过 SSE 返回曲目信息。搜索、播放和下载共享音频解析结果。

Author:
    Built on top of CharlesPikachu/musicdl.
'''
import os
import time
import uuid
import json
import queue
import threading
import requests
import io
import zipfile
import copy
import re
from collections import deque
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from itertools import chain
from urllib.parse import quote
from pathvalidate import sanitize_filename
from flask import Flask, request, Response, jsonify, send_from_directory, send_file, stream_with_context
from werkzeug.http import generate_etag
from musicdl.modules.utils import SongInfo

from musicdl import musicdl
from albums import album_search_client, list_episodes, resolve_episode, parent_album
from music_search import RESULT_PATHS, display_size, search_songs, resolve_song
from accounts import AccountStore, AccountClientLog, ACCOUNT_SOURCES, register_account_routes


# ---------------------------------------------------------------------------
# configuration
# ---------------------------------------------------------------------------
HERE = os.path.dirname(os.path.abspath(__file__))
STATIC_DIR = os.path.join(HERE, 'static')
DATA_DIR = Path(os.environ.get('MUSICDL_DATA_DIR', HERE))
ACCOUNTS = AccountStore(DATA_DIR)
QUEUE_DIR = DATA_DIR / 'queues'
QUEUE_LOCK = threading.Lock()

# Kuwo and QQ are enabled by default; other sources can be selected in the UI.
SUPPORTED_SOURCES = {
    'QQMusicClient':      {'label': 'QQ音乐',   'short': 'QQ',      'default': True},
    'KuwoMusicClient':    {'label': '酷我音乐', 'short': 'Kuwo',    'default': True},
    'MiguMusicClient':    {'label': '咪咕音乐', 'short': 'Migu',    'default': False},
    'NeteaseMusicClient': {'label': '网易云音乐', 'short': 'Netease', 'default': False},
    'KugouMusicClient':   {'label': '酷狗音乐', 'short': 'Kugou', 'default': False},
    'SodaMusicClient':    {'label': '汽水音乐', 'short': 'Soda', 'default': False},
    'YouTubeMusicClient': {'label': 'YouTube Music', 'short': 'YouTube', 'default': False},
    'XimalayaMusicClient': {'label': '喜马拉雅', 'short': 'Ximalaya', 'default': True, 'group': 'audio'},
    'LizhiMusicClient':   {'label': '荔枝', 'short': 'Lizhi', 'default': True, 'group': 'audio'},
    'QingtingMusicClient': {'label': '蜻蜓 FM', 'short': 'Qingting', 'default': True, 'group': 'audio'},
    'LRTSMusicClient':    {'label': '懒人听书', 'short': 'LRTS', 'default': True, 'group': 'audio'},
    'ITunesMusicClient':  {'label': 'iTunes 播客', 'short': 'ITunes', 'default': True, 'group': 'audio'},
}
SOURCE_ORDER = list(SUPPORTED_SOURCES)

SEARCH_SIZE_PER_SOURCE = 20      # 每个平台每页的候选数量（部分有声接口有自己的页大小）。
PER_SOURCE_TIMEOUT = 35          # seconds before a hanging source is abandoned
PREPARE_WAIT = 3                 # 每页共享的解析等待时间，不按曲目累加。
PREPARE_POOL = ThreadPoolExecutor(max_workers=10)
RESULT_EXT_TO_MIME = {
    'mp3': 'audio/mpeg', 'flac': 'audio/flac', 'wav': 'audio/wav',
    'm4a': 'audio/mp4', 'aac': 'audio/aac', 'ape': 'audio/x-ape', 'ogg': 'audio/ogg',
}


# ---------------------------------------------------------------------------
# musicdl client manager (one MusicClient, lazily built, holds all sources)
# ---------------------------------------------------------------------------
class ClientManager:
    def __init__(self):
        self._lock = threading.Lock()
        self._mc = None

    def _build(self):
        cfg = {s: {'search_size_per_source': SEARCH_SIZE_PER_SOURCE, 'disable_print': True,
                   'search_size_per_page': SEARCH_SIZE_PER_SOURCE,
                   'work_dir': os.path.join(os.environ.get('MUSICDL_DATA_DIR', HERE), 'musicdl_outputs'),
                   'default_search_cookies': ACCOUNTS.cookies(s),
                   'default_download_cookies': ACCOUNTS.cookies(s),
                   'default_parse_cookies': ACCOUNTS.cookies(s)}
               for s in SUPPORTED_SOURCES}
        for source in ACCOUNT_SOURCES:
            cfg[source]['logger_handle'] = AccountClientLog()
        return musicdl.MusicClient(music_sources=list(SUPPORTED_SOURCES.keys()),
                                   init_music_clients_cfg=cfg)

    def client(self, source):
        with self._lock:
            if self._mc is None:
                self._mc = self._build()
            return self._mc.music_clients[source]

    def reset(self):
        with self._lock:
            self._mc = None


MANAGER = ClientManager()


# ---------------------------------------------------------------------------
# 搜索、播放和下载通过同一个 token 共享曲目信息和解析结果。
# ---------------------------------------------------------------------------
class TrackRegistry:
    def __init__(self):
        self._lock = threading.Lock()
        self._tracks = {}

    def add(self, song_info, source):
        token = uuid.uuid4().hex[:16]
        client = MANAGER.client(source)
        headers = dict(getattr(client, 'default_download_headers', {}) or {})
        headers.update(dict(getattr(song_info, 'default_download_headers', {}) or {}))
        cookies = dict(getattr(client, 'default_download_cookies', {}) or {})
        cookies.update(dict(getattr(song_info, 'default_download_cookies', {}) or {}))
        with self._lock:
            self._tracks[token] = {
                'song_info': song_info,
                'source': source,
                'headers': headers,
                'cookies': cookies,
                'lock': threading.Lock(),
            }
        return token

    def get(self, token):
        with self._lock:
            return self._tracks.get(token)

    def clear_source(self, source):
        with self._lock:
            self._tracks = {token: entry for token, entry in self._tracks.items() if entry['source'] != source}


REGISTRY = TrackRegistry()


def needs_resolution(song):
    return hasattr(song, 'web_episode') or hasattr(song, 'web_music')


def resolved_entry(entry, *, preview=False):
    if needs_resolution(entry['song_info']):
        with entry['lock']:
            if not entry.get('resolved'):
                old = entry['song_info']
                entry['original'] = old
                client = MANAGER.client(entry['source'])
                song = resolve_song(client, old.web_music, preview=preview) if hasattr(old, 'web_music') else resolve_episode(client, old)
                song.song_name = old.song_name or song.song_name
                song.singers = old.singers or song.singers
                song.album = old.album or song.album
                song.cover_url = old.cover_url or song.cover_url
                song.duration = song.duration or old.duration
                entry['headers'].update(song.default_download_headers or {})
                entry['cookies'].update(song.default_download_cookies or {})
                entry['song_info'] = song
                entry['resolved'] = True
    return entry


class _NullProgress:
    '''A no-op stand-in for rich.Progress so we can call musicdl's `_search`
    without rendering anything to a terminal.'''
    def add_task(self, *a, **k): return 0
    def update(self, *a, **k): pass
    def advance(self, *a, **k): pass
    def __getattr__(self, _): return lambda *a, **k: None


def _track_payload(song_info, token):
    '''Serialize a SongInfo into the minimal JSON the frontend needs.'''
    def s(v):
        return '' if v is None else str(v)
    ext = s(song_info.ext).lower().lstrip('.')
    return {
        'token': token,
        'identifier': s(song_info.identifier),
        'needs_resolution': needs_resolution(song_info),
        'kind': 'album' if hasattr(song_info, 'web_album') else 'track',
        'album_token': token if hasattr(song_info, 'web_album') else None,
        'source': SUPPORTED_SOURCES.get(s(song_info.source), {}).get('short', s(song_info.source)),
        'source_label': SUPPORTED_SOURCES.get(s(song_info.source), {}).get('label', s(song_info.source)),
        'song_name': s(song_info.song_name) or '未知曲目',
        'singers': s(song_info.singers) or '未知艺人',
        'album': s(song_info.album),
        'ext': ext,
        'file_size': display_size(song_info),
        'duration': s(song_info.duration),
        'cover_url': s(song_info.cover_url),
        'has_lyric': bool(getattr(song_info, 'lyric', None)),
        'lossless': ext in {'flac', 'wav', 'ape', 'alac'},
    }


# ---------------------------------------------------------------------------
# streaming search: drive musicdl per result, emit each track as it resolves
# ---------------------------------------------------------------------------
def search_page(client, keyword, page):
    client = copy.copy(client)
    if client.source == 'ITunesMusicClient' and page > 1:
        return client, []  # iTunes 搜索接口没有页码，首次已获取其结果窗口。
    size = 40 if client.source == 'LRTSMusicClient' else SEARCH_SIZE_PER_SOURCE
    client.search_size_per_page = size
    client.search_size_per_source = size * page
    # 复用平台的页码、签名和游标构造；只搜索本页，不重复解析前页音频。
    urls = client._constructsearchurls(keyword=keyword, rule={'filter': 'songs'} if client.source == 'YouTubeMusicClient' else {}, request_overrides={})
    if client.source == 'YouTubeMusicClient':
        # ponytail: 原接口只有 limit，扩大结果窗口后截取本页；深翻页较慢，必要时再维护 continuation。
        for url in urls:
            url['web_offset'], url['web_limit'] = (page - 1) * size, size
        return client, urls
    return client, urls[page - 1::page]


def search_stream(keyword, sources, page=1):
    '''Generator yielding SSE messages. Every source runs concurrently; each
    resolved track is pushed the moment musicdl appends it to its result list.'''
    out = queue.Queue()
    seen_identifiers = set()
    seen_lock = threading.Lock()
    active = {'n': 0}
    prepare_until = time.monotonic() + PREPARE_WAIT

    def emit(event, data):
        out.put(f'event: {event}\ndata: {json.dumps(data, ensure_ascii=False)}\n\n')

    def run_source(source):
        pending = deque()

        def send_first():
            payload, future = pending.popleft()
            if future:
                try:
                    entry = future.result(timeout=max(0, prepare_until - time.monotonic()))
                    info = _track_payload(entry['song_info'], payload['token'])
                    for key in ('ext', 'lossless', 'duration', 'has_lyric'):
                        payload[key] = info[key]
                    payload['needs_resolution'] = False
                    payload['file_size'] = info['file_size'] or payload['file_size']
                except TimeoutError:
                    # 已经开始的请求继续完成，点播时复用同一个条目。
                    future.cancel()
                except Exception:
                    payload['preview_failed'] = True
            emit('result', payload)

        def prepare(_event, payload):
            future = None
            if payload['needs_resolution'] and time.monotonic() < prepare_until:
                future = PREPARE_POOL.submit(resolved_entry, REGISTRY.get(payload['token']), preview=True)
            pending.append((payload, future))
            if len(pending) >= 5 or not future:
                send_first()

        try:
            client = MANAGER.client(source)
            progress = _NullProgress()
            try:
                client, search_urls = search_page(client, keyword, page)
            except Exception as err:
                emit('source_error', {'source': source, 'message': type(err).__name__})
                return
            buckets = [[] for _ in search_urls]
            threads = []
            for i, url in enumerate(search_urls):
                t = threading.Thread(
                    target=_safe_search,
                    args=(client, keyword, url, buckets[i], progress),
                    daemon=True,
                )
                t.start()
                threads.append(t)

            deadline = time.time() + PER_SOURCE_TIMEOUT
            cursors = [0] * len(buckets)
            count = 0
            while True:
                drained = _drain(buckets, cursors, source, seen_identifiers, seen_lock, prepare)
                count += drained
                while pending and (not pending[0][1] or pending[0][1].done() or time.monotonic() >= prepare_until):
                    send_first()
                alive = any(t.is_alive() for t in threads)
                if not alive or time.time() > deadline:
                    break
                time.sleep(0.12)
            # final flush of anything that landed at the very end
            count += _drain(buckets, cursors, source, seen_identifiers, seen_lock, prepare)
            while pending:
                send_first()
            timed_out = any(t.is_alive() for t in threads)
            emit('source_done', {'source': source, 'count': count, 'timed_out': timed_out})
        except Exception as err:
            emit('source_error', {'source': source, 'message': type(err).__name__})
        finally:
            with seen_lock:
                active['n'] -= 1
                if active['n'] == 0:
                    out.put(None)  # sentinel: all sources finished

    valid = [s for s in SOURCE_ORDER if s in sources]
    if not valid:
        yield 'event: done\ndata: {"count": 0}\n\n'
        return

    active['n'] = len(valid)
    for source in valid:
        emit('source_start', {'source': source,
                              'label': SUPPORTED_SOURCES[source]['label']})
        threading.Thread(target=run_source, args=(source,), daemon=True).start()

    total = 0
    while True:
        msg = out.get()
        if msg is None:
            break
        if msg.startswith('event: result'):
            total += 1
        yield msg
    yield f'event: done\ndata: {{"count": {total}}}\n\n'


def _safe_search(client, keyword, url, bucket, progress):
    try:
        if client.source in RESULT_PATHS:
            bucket.extend(search_songs(client, url))
            return
        if client.source == 'YouTubeMusicClient':
            results = []
            for method in ('ytmusicapi', 'rapidapi'):
                candidate = next(item for item in url['candidate_apis'] if item['method'] == method)
                try:
                    response = candidate['api'](**candidate['inputs'])
                    results = [item for item in response if item.get('resultType') == 'song'] if method == 'ytmusicapi' else response.json().get('result', [])
                except Exception:
                    continue
                if results:
                    break
            offset = url.get('web_offset', 0)
            for result in results[offset:offset + url.get('web_limit', SEARCH_SIZE_PER_SOURCE)]:
                if not result.get('videoId') or not result.get('title'):
                    continue
                album = result.get('album') or ''
                cover = result.get('thumbnail') or result.get('thumbnails') or ''
                if isinstance(cover, list):
                    cover = cover[-1].get('url', '') if cover else ''
                song = SongInfo(source=client.source, identifier=result['videoId'], song_name=result['title'],
                                singers=result.get('author') or ', '.join(a.get('name', '') for a in result.get('artists', []) or []),
                                album=album.get('name', '') if isinstance(album, dict) else album,
                                cover_url=cover, duration=result.get('duration') or result.get('length') or '')
                song.web_music = result
                bucket.append(song)
            return
        if isinstance(getattr(client, 'source', None), str) and SUPPORTED_SOURCES.get(client.source, {}).get('group') == 'audio':
            client = album_search_client(client)
        client._search(keyword=keyword, search_url=url, request_overrides={},
                        song_infos=bucket, progress=progress)
    except Exception:
        pass


def _drain(buckets, cursors, source, seen, lock, emit):
    '''Emit every newly-appeared track across all page buckets; dedup by id.'''
    emitted = 0
    for i, bucket in enumerate(buckets):
        while cursors[i] < len(bucket):
            song_info = bucket[cursors[i]]
            cursors[i] += 1
            for track in getattr(song_info, 'episodes', None) or [song_info]:
                try:
                    ident = (source, 'album' if hasattr(track, 'web_album') else 'track', str(track.identifier))
                    with lock:
                        if ident in seen:
                            continue
                        seen.add(ident)
                    token = REGISTRY.add(track, source)
                    payload = _track_payload(track, token)
                    parent = parent_album(track) if not hasattr(track, 'web_album') else None
                    if parent:
                        payload['album_token'] = REGISTRY.add(parent, source)
                    emit('result', payload)
                    emitted += 1
                except Exception:
                    continue
    return emitted


# ---------------------------------------------------------------------------
# Flask app + routes
# ---------------------------------------------------------------------------
app = Flask(__name__, static_folder=None)


def account_changed(source):
    MANAGER.reset()
    REGISTRY.clear_source(source)


register_account_routes(app, ACCOUNTS, account_changed)
requests.packages.urllib3.disable_warnings()


@app.route('/')
def index():
    return send_from_directory(STATIC_DIR, 'index.html')


@app.route('/static/<path:fname>')
def static_files(fname):
    return send_from_directory(STATIC_DIR, fname)


@app.route('/api/sources')
def api_sources():
    return jsonify([
        {'id': sid, 'label': SUPPORTED_SOURCES[sid]['label'],
         'short': SUPPORTED_SOURCES[sid]['short'], 'default': SUPPORTED_SOURCES[sid]['default'],
         'group': SUPPORTED_SOURCES[sid].get('group', 'music')}
        for sid in SOURCE_ORDER
    ])


@app.route('/api/queue', methods=['GET', 'PUT'])
def api_queue():
    # 浏览器只提交本服务发放的 token，恢复播放所需的原始记录始终留在服务端。
    key = request.cookies.get('musicdl_queue', '')
    if not re.fullmatch('[0-9a-f]{32}', key):
        if request.method != 'GET':
            return jsonify(error='未能识别播放队列，请允许本站 Cookie 后刷新'), 409
        key = uuid.uuid4().hex
    path = QUEUE_DIR / f'{key}.json'
    if request.method == 'GET':
        tracks = []
        try:
            with QUEUE_LOCK:
                content = path.read_bytes() if path.exists() else b'[]'
            records = json.loads(content)
            if not isinstance(records, list):
                raise ValueError()
            for record in records:
                song = SongInfo.fromdict(record)
                if song.source not in SUPPORTED_SOURCES or not song.identifier:
                    raise ValueError()
                if 'web_episode' in record:
                    song.web_episode = record['web_episode']
                else:
                    song.web_music = record['web_music']
                tracks.append(_track_payload(song, REGISTRY.add(song, song.source)))
        except (OSError, ValueError, KeyError, TypeError, AttributeError):
            return jsonify(error='播放队列读取失败，已保留原文件'), 500
        response = jsonify(tracks)
    else:
        if not request.is_json or (request.content_length or 0) > 1024 * 1024:
            return jsonify(error='队列请求格式无效或过大'), 400
        tokens = request.get_json(silent=True)
        if not isinstance(tokens, list) or not all(isinstance(t, str) for t in tokens) or len(set(tokens)) != len(tokens):
            return jsonify(error='无效的播放队列'), 400
        records = []
        for token in tokens:
            entry = REGISTRY.get(token)
            if not entry:
                return jsonify(error='队列中有过期曲目，请刷新后重试'), 409
            song = entry.get('original', entry['song_info'])
            if not needs_resolution(song):
                return jsonify(error='只能加入歌曲和单集'), 400
            records.append({k: getattr(song, k) for k in (
                'source', 'identifier', 'song_name', 'singers', 'album', 'cover_url', 'duration',
                'web_episode' if hasattr(song, 'web_episode') else 'web_music')})
        try:
            content = json.dumps(records, ensure_ascii=False).encode('utf-8')
            with QUEUE_LOCK:
                previous = path.read_bytes() if path.exists() else b'[]'
                if not request.if_match.contains(generate_etag(previous)):
                    return jsonify(error='其他页面已修改队列，本次未保存，请刷新后重试'), 412
                if records:
                    QUEUE_DIR.mkdir(parents=True, exist_ok=True, mode=0o700)
                    temp = path.with_suffix(f'.{uuid.uuid4().hex}.tmp')
                    try:
                        temp.write_bytes(content)
                        temp.replace(path)
                    finally:
                        temp.unlink(missing_ok=True)
                else:
                    path.unlink(missing_ok=True)
        except (OSError, TypeError, ValueError):
            return jsonify(error='播放队列保存失败，请检查数据目录'), 500
        response = jsonify(ok=True)
    response.set_etag(generate_etag(content))
    response.set_cookie('musicdl_queue', key, max_age=365 * 86400, path='/api/queue',
                        httponly=True, samesite='Strict', secure=request.is_secure)
    response.headers['Cache-Control'] = 'no-store'
    return response


@app.route('/api/search')
def api_search():
    keyword = (request.args.get('q') or '').strip()
    raw_sources = (request.args.get('sources') or '').strip()
    sources = [s for s in raw_sources.split(',') if s in SUPPORTED_SOURCES]
    if not sources:
        sources = [s for s in SOURCE_ORDER if SUPPORTED_SOURCES[s]['default']
                   and SUPPORTED_SOURCES[s].get('group', 'music') == 'music']
    if not keyword:
        return jsonify({'error': '请输入搜索关键词'}), 400
    try:
        page = int(request.args.get('page', '1'))
        if not 1 <= page <= 1000:
            raise ValueError()
    except ValueError:
        return jsonify({'error': '页码应为 1 至 1000 的整数'}), 400

    @stream_with_context
    def generate():
        yield 'retry: 10000\n\n'
        for msg in (search_stream(keyword, sources) if page == 1 else search_stream(keyword, sources, page=page)):
            yield msg

    return Response(generate(), mimetype='text/event-stream',
                    headers={'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no'})


def audio_chunks(upstream):
    """在发送附件头或 ZIP 条目前排除上游错误页，最多预读一个块。"""
    content_type = upstream.headers.get('Content-Type', '').split(';', 1)[0].strip().lower()
    if content_type in ('text/html', 'application/xhtml+xml', 'application/json', 'application/xml', 'text/xml'):
        raise ValueError('音频源返回了错误页面，可能需要登录、链接已失效或访问受限')
    chunks = (chunk for chunk in upstream.iter_content(chunk_size=64 * 1024) if chunk)
    first = next(chunks, b'')
    validate_audio_prefix(first)
    return chain((first,), chunks)


def validate_audio_prefix(first):
    prefix = first[:512].lstrip(b'\xef\xbb\xbf \t\r\n').lower()
    if not first or prefix.startswith((b'<!doctype html', b'<html', b'<head', b'<body', b'<?xml')):
        raise ValueError('音频源未返回有效音频内容')


@app.post('/api/prepare/<token>')
def api_prepare(token):
    entry = REGISTRY.get(token)
    if not entry:
        return jsonify(error='结果已过期，请重新搜索'), 404
    if hasattr(entry['song_info'], 'web_album'):
        return jsonify(error='请先选择单集'), 400
    try:
        resolved_entry(entry, preview=request.args.get('preview') == '1')
    except Exception:
        return jsonify(error='解析失败，请重试或检查账号权限'), 502
    info = _track_payload(entry['song_info'], token)
    return jsonify(ok=True, file_size=info['file_size'], duration=info['duration'], lossless=info['lossless'])


@app.route('/api/stream/<token>')
@app.route('/api/download/<token>')
def api_stream(token):
    '''Proxy the upstream audio with Range support so <audio> can seek.'''
    entry = REGISTRY.get(token)
    if not entry:
        return 'expired', 404
    try:
        entry = resolved_entry(entry)
    except Exception:
        return '音频暂不可用，请稍后重试或检查账号权限', 502
    song = entry['song_info']
    contents = getattr(song, 'downloaded_contents', None)
    if isinstance(contents, bytes) and contents:
        try:
            validate_audio_prefix(contents)
        except ValueError:
            return '音频源未返回有效音频', 502
        ext = str(song.ext or 'mp3').lstrip('.').lower()
        filename = sanitize_filename(f'{song.song_name} - {song.singers}.{ext}') or 'track'
        response = send_file(io.BytesIO(contents), mimetype=RESULT_EXT_TO_MIME.get(ext, 'application/octet-stream'),
                            as_attachment=request.path.startswith('/api/download/'), download_name=filename,
                            conditional=True, etag=False, max_age=0)
        response.headers['Cache-Control'] = 'no-store'
        return response
    url = getattr(song, 'download_url', None)
    if not isinstance(url, str) or not url.startswith('http'):
        return 'no audio url', 404

    upstream_headers = dict(entry['headers'])
    range_header = request.headers.get('Range')
    if range_header:
        upstream_headers['Range'] = range_header

    try:
        up = requests.get(url, headers=upstream_headers, cookies=entry['cookies'],
                          stream=True, timeout=(10, 30), verify=False)
    except Exception as err:
        return '音频源连接失败，请稍后重试', 502

    if up.status_code not in (200, 206):
        status = up.status_code
        up.close()
        return '音频源暂时不可用，请重新搜索后重试', status

    try:
        chunks = audio_chunks(up)
    except Exception:
        up.close()
        return '音频源未返回有效音频，请重试或检查平台账号权限', 502

    ext = (str(song.ext) or 'mp3').lstrip('.').lower()
    resp_headers = {
        'Content-Type': RESULT_EXT_TO_MIME.get(ext, 'application/octet-stream'),
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-cache',
    }
    if request.path.startswith('/api/download/'):
        filename = sanitize_filename(f'{song.song_name} - {song.singers}.{ext}') or 'track'
        resp_headers['Content-Disposition'] = f"attachment; filename=track; filename*=UTF-8''{quote(filename, safe='')}"
        resp_headers['Cache-Control'] = 'no-store'
    for h in ('Content-Length', 'Content-Range'):
        if h in up.headers:
            resp_headers[h] = up.headers[h]

    def generate():
        try:
            for chunk in chunks:
                if chunk:
                    yield chunk
        finally:
            up.close()

    return Response(stream_with_context(generate()), status=up.status_code,
                    headers=resp_headers)


class _ZipStream(io.RawIOBase):
    """不可寻址的 ZIP 输出缓冲，每个音频块写入后立即排空。"""
    def __init__(self):
        super().__init__()
        self.chunks = []

    def write(self, data):
        self.chunks.append(data)
        return len(data)

    def drain(self):
        data = b''.join(self.chunks)
        self.chunks.clear()
        return data


BATCH_PROGRESS = {}
BATCH_LOCK = threading.Lock()


@app.route('/api/album/<token>')
def api_album(token):
    entry = REGISTRY.get(token)
    if not entry or not hasattr(entry['song_info'], 'web_album'):
        return jsonify({'error': '专辑已过期或不支持打开，请重新搜索'}), 404
    try:
        with entry['lock']:
            if 'album_payload' not in entry or request.args.get('refresh') == '1':
                episodes, note = list_episodes(MANAGER.client(entry['source']), entry['song_info'])
                tracks = []
                for album_index, episode in enumerate(episodes, 1):
                    episode_token = REGISTRY.add(episode, entry['source'])
                    REGISTRY.get(episode_token)['album_token'] = token
                    REGISTRY.get(episode_token)['album_index'] = album_index
                    tracks.append(_track_payload(episode, episode_token))
                entry['album_payload'] = {'album': _track_payload(entry['song_info'], token), 'tracks': tracks, 'note': note}
            return jsonify(entry['album_payload'])
    except Exception:
        app.logger.warning('专辑目录获取失败')
        return jsonify({'error': '专辑目录读取失败，请稍后重试；平台可能限制访问'}), 502


def _update_batch(batch_id, **fields):
    if batch_id is not None:
        with BATCH_LOCK:
            if batch_id in BATCH_PROGRESS:
                BATCH_PROGRESS[batch_id].update(fields, updated=time.time())


def batch_cancel_requested(batch_id):
    with BATCH_LOCK:
        return bool(BATCH_PROGRESS.get(batch_id, {}).get('cancel_requested'))


def stream_audio_zip(entries, batch_id=None):
    output, errors = _ZipStream(), []
    failed_indices = []
    received = 0
    with zipfile.ZipFile(output, 'w', compression=zipfile.ZIP_STORED, allowZip64=True) as archive:
        for index, entry in enumerate(entries, 1):
            if batch_cancel_requested(batch_id):
                break
            song = entry['song_info']
            filename = sanitize_filename(f'{song.song_name} - {song.singers}.{song.ext or "audio"}', platform='universal') or 'audio'
            filename = f'{index:03d} - {filename}'
            _update_batch(batch_id, current=f'{index:03d} - {song.song_name}')
            upstream = None
            try:
                entry = resolved_entry(entry)
                if batch_cancel_requested(batch_id):
                    break
                song = entry['song_info']
                filename = f'{index:03d} - ' + (sanitize_filename(f'{song.song_name} - {song.singers}.{song.ext}', platform='universal') or 'audio')
                _update_batch(batch_id, current=filename)
                url = getattr(song, 'download_url', None)
                if not isinstance(url, str) or not url.startswith(('https://', 'http://')):
                    raise ValueError('无音频地址')
                headers = {k: v for k, v in entry['headers'].items() if k.lower() != 'range'}
                upstream = requests.get(url, headers=headers, cookies=entry['cookies'], stream=True,
                                        timeout=(10, 30), verify=False)
                if upstream.status_code != 200:
                    raise ValueError(f'HTTP {upstream.status_code}')
                chunks = audio_chunks(upstream)
                info = zipfile.ZipInfo(filename, date_time=time.localtime()[:6])
                with archive.open(info, 'w', force_zip64=True) as target:
                    yield output.drain()
                    for chunk in chunks:
                        if batch_cancel_requested(batch_id):
                            errors.append(f'{filename}：用户取消，文件可能不完整，请重新下载。')
                            failed_indices.append(index - 1)
                            break
                        if chunk:
                            target.write(chunk)
                            received += len(chunk)
                            _update_batch(batch_id, received=received)
                            yield output.drain()
            except Exception as err:
                errors.append(f'{filename}：{type(err).__name__}；若存在同名音频文件，它可能不完整，请重新下载。')
                failed_indices.append(index - 1)
            finally:
                if upstream is not None:
                    upstream.close()
            yield output.drain()
            _update_batch(batch_id, processed=index, failed=len(errors), failed_indices=list(failed_indices))
        if errors:
            archive.writestr('下载失败清单.txt', '\n'.join(errors).encode('utf-8'))
        if batch_cancel_requested(batch_id):
            archive.writestr('打包已取消.txt', '用户取消了打包，此 ZIP 仅包含取消前写入的内容，不代表所选单集已全部下载。中断的单集请按失败清单重新下载。'.encode('utf-8'))
    yield output.drain()


@app.route('/api/download-batch', methods=['POST'])
def api_download_batch():
    tokens = list(dict.fromkeys(request.form.getlist('tokens')))
    retry_of = request.form.get('retry_of')
    if retry_of:
        with BATCH_LOCK:
            previous = BATCH_PROGRESS.get(retry_of)
            if not previous or previous['state'] != 'done':
                return '原下载任务未完成或已过期', 400
            tokens = [previous['tokens'][i] for i in previous['failed_indices']]
    if not tokens:
        return '请至少选择一个单集', 400
    entries = [REGISTRY.get(token) for token in tokens]
    if any(entry is None for entry in entries):
        return '部分结果已过期，请重新搜索后下载', 404
    if any(SUPPORTED_SOURCES.get(entry['source'], {}).get('group') != 'audio' for entry in entries):
        return '批量下载仅支持有声单集', 400
    album_tokens = {entry.get('album_token') for entry in entries}
    if len(album_tokens) != 1 or None in album_tokens:
        return '请进入同一个有声专辑后选择单集下载', 400
    album_name = getattr(entries[0]['song_info'], 'album', None) or '有声单集'
    positions = sorted(entry.get('album_index', index) for index, entry in enumerate(entries, 1))
    range_label = f'{positions[0]}-{positions[-1]}'
    if positions[-1] - positions[0] + 1 != len(positions):
        range_label += f'-选{len(positions)}集'
    suffix = f'-{range_label}' + ('-重试' if retry_of else '') + '.zip'
    zip_name = (sanitize_filename(album_name, platform='universal', max_len=255 - len(suffix.encode('utf-8'))) or '有声单集') + suffix
    batch_id = request.form.get('batch_id') or uuid.uuid4().hex
    if len(batch_id) != 32 or any(c not in '0123456789abcdef' for c in batch_id):
        return '无效的下载任务标识', 400
    with BATCH_LOCK:
        expired = [key for key, value in BATCH_PROGRESS.items() if time.time() - value['updated'] > 3600]
        for key in expired:
            del BATCH_PROGRESS[key]
        if batch_id in BATCH_PROGRESS:
            return '下载任务已存在', 409
        if len(BATCH_PROGRESS) >= 128:
            return '下载任务过多，请稍后再试', 429
        BATCH_PROGRESS[batch_id] = dict(state='running', total=len(entries), processed=0, failed=0,
                                        received=0, current='', updated=time.time(), tokens=tokens, failed_indices=[])

    def generate():
        try:
            yield from stream_audio_zip(entries, batch_id)
            with BATCH_LOCK:
                state = BATCH_PROGRESS.get(batch_id)
                if state:
                    state.update(state='cancelled' if state.get('cancel_requested') else 'done', current='', updated=time.time())
        except GeneratorExit:
            _update_batch(batch_id, state='cancelled')
            raise
        except Exception:
            _update_batch(batch_id, state='error')
            raise

    return Response(stream_with_context(generate()), mimetype='application/zip', headers={
        'Content-Disposition': "attachment; filename=audio.zip; filename*=UTF-8''" + quote(zip_name, safe=''),
        'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no',
    })


@app.post('/api/download-batch/<batch_id>/cancel')
def api_cancel_batch(batch_id):
    if not request.is_json:
        return jsonify(error='请求格式无效'), 400
    with BATCH_LOCK:
        state = BATCH_PROGRESS.get(batch_id)
        if state is None:
            return jsonify(error='任务不存在或已过期'), 404
        if state['state'] in ('running', 'cancelling'):
            state.update(cancel_requested=True, state='cancelling', updated=time.time())
        return jsonify(state=state['state'])


@app.route('/api/download-batch/<batch_id>/progress')
def api_batch_progress(batch_id):
    with BATCH_LOCK:
        state = dict(BATCH_PROGRESS.get(batch_id) or {})
    state.pop('tokens', None)
    state.pop('failed_indices', None)
    return jsonify(state), 200 if state else 404, {'Cache-Control': 'no-store'}


@app.route('/api/cover/<token>')
def api_cover(token):
    '''Proxy cover art (some hosts block hotlinking / need referer).'''
    entry = REGISTRY.get(token)
    if not entry:
        return '', 404
    url = getattr(entry['song_info'], 'cover_url', None)
    if not isinstance(url, str) or not url.startswith('http'):
        return '', 404
    try:
        up = requests.get(url, headers={'User-Agent': entry['headers'].get('User-Agent', 'Mozilla/5.0')},
                          timeout=(10, 20), verify=False)
        return Response(up.content, status=up.status_code,
                        headers={'Content-Type': up.headers.get('Content-Type', 'image/jpeg'),
                                 'Cache-Control': 'public, max-age=86400'})
    except Exception:
        return '', 502


@app.route('/api/lyric/<token>')
def api_lyric(token):
    entry = REGISTRY.get(token)
    if not entry:
        return jsonify({'lyric': ''})
    return jsonify({'lyric': getattr(entry['song_info'], 'lyric', '') or ''})


if __name__ == '__main__':
    port = int(os.environ.get('PORT', 5000))
    print(f'\n  🎵  Music player running at  http://127.0.0.1:{port}\n')
    app.run(host=os.environ.get('HOST', '127.0.0.1'), port=port, threaded=True, debug=False)
