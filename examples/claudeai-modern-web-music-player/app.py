'''
Function:
    A modern web-based music search / download / player powered by musicdl.

    The hard, slow part of musicdl is search: for every track it resolves the real
    audio URL (network round-trips), which is why a naive blocking call feels frozen.
    This server never blocks on that. It drives musicdl's per-result `_search` itself,
    watches the shared result list grow, and streams every track to the browser the
    instant it is resolved (Server-Sent Events). A per-source watchdog abandons any
    source that hangs, so one stuck platform can never freeze the whole UI.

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
from urllib.parse import quote
from pathvalidate import sanitize_filename
from flask import Flask, request, Response, jsonify, send_from_directory, stream_with_context

from musicdl import musicdl
from albums import album_search_client, list_episodes, resolve_episode, parent_album


# ---------------------------------------------------------------------------
# configuration
# ---------------------------------------------------------------------------
HERE = os.path.dirname(os.path.abspath(__file__))
STATIC_DIR = os.path.join(HERE, 'static')

# Kuwo and QQ are enabled by default; other sources can be selected in the UI.
SUPPORTED_SOURCES = {
    'MiguMusicClient':    {'label': '咪咕音乐', 'short': 'Migu',    'default': False},
    'NeteaseMusicClient': {'label': '网易云音乐', 'short': 'Netease', 'default': False},
    'KuwoMusicClient':    {'label': '酷我音乐', 'short': 'Kuwo',    'default': True},
    'QQMusicClient':      {'label': 'QQ音乐',   'short': 'QQ',      'default': True},
    'KugouMusicClient':   {'label': '酷狗音乐', 'short': 'Kugou', 'default': False},
    'SodaMusicClient':    {'label': '汽水音乐', 'short': 'Soda', 'default': False},
    'XimalayaMusicClient': {'label': '喜马拉雅', 'short': 'Ximalaya', 'default': True, 'group': 'audio'},
    'LizhiMusicClient':   {'label': '荔枝', 'short': 'Lizhi', 'default': True, 'group': 'audio'},
    'QingtingMusicClient': {'label': '蜻蜓 FM', 'short': 'Qingting', 'default': True, 'group': 'audio'},
    'LRTSMusicClient':    {'label': '懒人听书', 'short': 'LRTS', 'default': True, 'group': 'audio'},
    'ITunesMusicClient':  {'label': 'iTunes 播客', 'short': 'ITunes', 'default': True, 'group': 'audio'},
}
SOURCE_ORDER = list(SUPPORTED_SOURCES)

SEARCH_SIZE_PER_SOURCE = 8       # how many tracks to try to resolve per source
PER_SOURCE_TIMEOUT = 35          # seconds before a hanging source is abandoned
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
                   'work_dir': os.path.join(os.environ.get('MUSICDL_DATA_DIR', HERE), 'musicdl_outputs')}
               for s in SUPPORTED_SOURCES}
        return musicdl.MusicClient(music_sources=list(SUPPORTED_SOURCES.keys()),
                                   init_music_clients_cfg=cfg)

    def client(self, source):
        with self._lock:
            if self._mc is None:
                self._mc = self._build()
        return self._mc.music_clients[source]


MANAGER = ClientManager()


# ---------------------------------------------------------------------------
# in-memory registry: token -> resolved track (so play/download need no re-search)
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


REGISTRY = TrackRegistry()


def resolved_entry(entry):
    if hasattr(entry['song_info'], 'web_episode'):
        with entry['lock']:
            if not entry.get('resolved'):
                old = entry['song_info']
                song = resolve_episode(MANAGER.client(entry['source']), old)
                song.song_name, song.singers, song.album = old.song_name, old.singers, old.album
                entry['song_info'] = song
                entry['headers'].update(song.default_download_headers or {})
                entry['cookies'].update(song.default_download_cookies or {})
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
        'kind': 'album' if hasattr(song_info, 'web_album') else 'track',
        'album_token': token if hasattr(song_info, 'web_album') else None,
        'source': SUPPORTED_SOURCES.get(s(song_info.source), {}).get('short', s(song_info.source)),
        'source_label': SUPPORTED_SOURCES.get(s(song_info.source), {}).get('label', s(song_info.source)),
        'song_name': s(song_info.song_name) or '未知曲目',
        'singers': s(song_info.singers) or '未知艺人',
        'album': s(song_info.album),
        'ext': ext,
        'file_size': s(song_info.file_size),
        'duration': s(song_info.duration),
        'cover_url': s(song_info.cover_url),
        'has_lyric': bool(getattr(song_info, 'lyric', None)),
        'lossless': ext in {'flac', 'wav', 'ape', 'alac'},
    }


# ---------------------------------------------------------------------------
# streaming search: drive musicdl per result, emit each track as it resolves
# ---------------------------------------------------------------------------
def search_stream(keyword, sources):
    '''Generator yielding SSE messages. Every source runs concurrently; each
    resolved track is pushed the moment musicdl appends it to its result list.'''
    out = queue.Queue()
    seen_identifiers = set()
    seen_lock = threading.Lock()
    active = {'n': 0}

    def emit(event, data):
        out.put(f'event: {event}\ndata: {json.dumps(data, ensure_ascii=False)}\n\n')

    def run_source(source):
        try:
            client = MANAGER.client(source)
            progress = _NullProgress()
            try:
                search_urls = client._constructsearchurls(keyword=keyword, rule={}, request_overrides={})
            except Exception as err:
                emit('source_error', {'source': source, 'message': str(err)})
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
                drained = _drain(buckets, cursors, source, seen_identifiers, seen_lock, emit)
                count += drained
                alive = any(t.is_alive() for t in threads)
                if not alive or time.time() > deadline:
                    break
                time.sleep(0.12)
            # final flush of anything that landed at the very end
            count += _drain(buckets, cursors, source, seen_identifiers, seen_lock, emit)
            timed_out = any(t.is_alive() for t in threads)
            emit('source_done', {'source': source, 'count': count, 'timed_out': timed_out})
        except Exception as err:
            emit('source_error', {'source': source, 'message': str(err)})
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

    @stream_with_context
    def generate():
        yield 'retry: 10000\n\n'
        for msg in search_stream(keyword, sources):
            yield msg

    return Response(generate(), mimetype='text/event-stream',
                    headers={'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no'})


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
        return '单集暂不可用，请稍后重试或检查账号权限', 502
    song = entry['song_info']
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
        return f'upstream error: {err}', 502

    if up.status_code not in (200, 206):
        status = up.status_code
        up.close()
        return '音频源暂时不可用，请重新搜索后重试', status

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
            for chunk in up.iter_content(chunk_size=64 * 1024):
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
        app.logger.exception('专辑目录获取失败')
        return jsonify({'error': '专辑目录读取失败，请稍后重试；平台可能限制访问'}), 502


def _update_batch(batch_id, **fields):
    if batch_id is not None:
        with BATCH_LOCK:
            if batch_id in BATCH_PROGRESS:
                BATCH_PROGRESS[batch_id].update(fields, updated=time.time())


def stream_audio_zip(entries, batch_id=None):
    output, errors = _ZipStream(), []
    failed_indices = []
    received = 0
    with zipfile.ZipFile(output, 'w', compression=zipfile.ZIP_STORED, allowZip64=True) as archive:
        for index, entry in enumerate(entries, 1):
            song = entry['song_info']
            filename = sanitize_filename(f'{song.song_name} - {song.singers}.{song.ext or "audio"}', platform='universal') or 'audio'
            filename = f'{index:03d} - {filename}'
            _update_batch(batch_id, current=f'{index:03d} - {song.song_name}')
            upstream = None
            try:
                entry = resolved_entry(entry)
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
                info = zipfile.ZipInfo(filename, date_time=time.localtime()[:6])
                with archive.open(info, 'w', force_zip64=True) as target:
                    yield output.drain()
                    for chunk in upstream.iter_content(chunk_size=64 * 1024):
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
            _update_batch(batch_id, state='done', current='')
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
