"""验证网页分类、搜索调用、单集展开与流式下载，不访问外网。"""
import inspect
import threading
import io
import zipfile
from bs4 import BeautifulSoup
from unittest.mock import Mock, patch
from types import SimpleNamespace
from urllib.parse import unquote

import app
from musicdl.modules.sources import MusicClientBuilder


for source in app.SOURCE_ORDER:
    cls = MusicClientBuilder.REGISTERED_MODULES[source]
    signature = inspect.signature(cls._search)
    received = []

    def search(**kwargs):
        signature.bind(None, **kwargs)
        received.append(kwargs)

    app._safe_search(Mock(_search=search), '测试', 'https://example.com', [], app._NullProgress())
    assert received, f'{cls.__name__} 搜索参数不兼容'

with app.app.test_client() as client:
    page = client.get('/')
    assert page.status_code == 200
    # ZIP 提交到已有隐藏框架，避免打开空白标签页或离开当前专辑。
    html = BeautifulSoup(page.data, 'html.parser')
    assert len(html.find_all('main')) == 1
    assert not html.select('.skip-link')
    assert html.find('form', attrs={'role': 'search', 'aria-label': '搜索音乐或有声内容'})
    assert not html.find(id='searchStatus').has_attr('role')
    assert html.find(id='searchStatus').name == 'h2'
    assert html.find(id='searchStatus').find_parent('main')
    assert not html.find(id='searchStatus').has_attr('aria-live')
    assert html.find(id='searchAnnouncement')['role'] == 'status'
    assert html.find(id='playbackError')['role'] == 'status'
    assert not html.find(id='playbackStatus').has_attr('role')
    assert not html.find(id='albumNote').has_attr('role')
    assert not html.find(id='batchDetails').has_attr('aria-live')
    for landmark_id in ('sourceFilters', 'player', 'batchPanel'):
        region = html.find('section', id=landmark_id)
        assert region and region.get('aria-label')
    assert html.find(id='batchPanel').parent.name == 'body', '进度面板必须独立于搜索结果滚动区域'
    batch_form = html.find('form', id='batchForm')
    target = batch_form['target']
    assert not target.startswith('_') and 'noopener' not in batch_form.get('rel', [])
    assert html.find('iframe', attrs={'name': target}).has_attr('hidden')
    sources = client.get('/api/sources').json
    assert len(sources) == 12
    assert not any(s['id'] == 'SpotifyMusicClient' for s in sources)
    assert next(s for s in sources if s['id'] == 'YouTubeMusicClient')['default'] is False
    assert [s['id'] for s in sources[:2]] == ['QQMusicClient', 'KuwoMusicClient']
    assert html.find(id='volTrack')['value'] == '100'
    assert html.find(id='volTrack')['aria-label'] == '音量'
    assert not html.find(id='hotkeyHelp')
    menu = html.find(id='trackMenu')
    assert menu['role'] == 'menu' and menu.has_attr('hidden')
    assert [item.get_text() for item in menu.select('[role="menuitem"]')] == ['加入播放队列', '下载']
    assert menu.find(id='trackDownload').has_attr('download')
    more = html.select_one('#player #playerMore')
    assert more['aria-haspopup'] == 'menu' and more['aria-controls'] == 'trackMenu'
    assert more['aria-disabled'] == 'true' and more['aria-expanded'] == 'false'
    assert not html.select('#player :is(input,select,button):is([hidden],[disabled],[aria-hidden="true"])')
    assert html.find(id='queueOpen')['aria-controls'] == 'queueDialog'
    assert html.find('dialog', id='queueDialog').find('ol', id='queueList')
    for control, keys, hints in [
        ('searchInput', 'S', ['S']),
        ('queueOpen', 'Q', ['Q']),
        ('playBtn', 'P Space', ['P', '空格']),
        ('prevBtn', 'Control+ArrowLeft', ['Ctrl+←']),
        ('nextBtn', 'Control+ArrowRight', ['Ctrl+→']),
        ('seekTrack', 'ArrowLeft ArrowRight', ['← 快退 5 秒', '→ 快进 5 秒']),
        ('volTrack', 'Control+ArrowUp Control+ArrowDown', ['Ctrl+↑', 'Ctrl+↓']),
    ]:
        element = html.find(id=control)
        assert element['aria-keyshortcuts'] == keys
        assert all(hint in element['title'] for hint in hints)
    assert [s['id'] for s in sources if s['default'] and s['group'] == 'music'] == ['QQMusicClient', 'KuwoMusicClient']
    assert [s['id'] for s in sources if s['group'] == 'audio'] == ['XimalayaMusicClient', 'LizhiMusicClient', 'QingtingMusicClient', 'LRTSMusicClient', 'ITunesMusicClient']
    assert all(s['default'] for s in sources if s['group'] == 'audio')
    assert client.get('/api/search?q=').status_code == 400
    with patch.object(app, 'search_stream', return_value=iter(())) as search:
        client.get('/api/search?q=test').get_data()
        search.assert_called_once_with('test', ['QQMusicClient', 'KuwoMusicClient'])
    with patch.object(app, 'search_stream', return_value=iter(())) as search:
        client.get('/api/search?q=test&sources=ITunesMusicClient').get_data()
        search.assert_called_once_with('test', ['ITunesMusicClient'])
    with patch.object(app, 'search_stream', return_value=iter(())) as search:
        client.get('/api/search?q=test&sources=KuwoMusicClient&page=2').get_data()
        search.assert_called_once_with('test', ['KuwoMusicClient'], page=2)
    for page in ('0', '-1', 'abc', '1001'):
        assert client.get(f'/api/search?q=test&page={page}').status_code == 400

# 专辑必须展开为单集；同源重复单集去重，不同平台的相同 ID 不能互相覆盖。
episodes = [SimpleNamespace(identifier=str(i)) for i in range(2)]
buckets = [[SimpleNamespace(episodes=episodes), episodes[0]]]
seen, events = set(), []
with patch.object(app.REGISTRY, 'add', return_value='token') as add, \
        patch.object(app, '_track_payload', side_effect=lambda track, token: track.identifier):
    cursors = [0]
    assert app._drain(buckets, cursors, 'ITunesMusicClient', seen, threading.Lock(), lambda *e: events.append(e)) == 2
    assert app._drain(buckets, cursors, 'ITunesMusicClient', seen, threading.Lock(), lambda *e: events.append(e)) == 0
    assert app._drain([[episodes[0]]], [0], 'LizhiMusicClient', seen, threading.Lock(), lambda *e: events.append(e)) == 1
    assert add.call_count == 3
    assert events == [('result', '0'), ('result', '1'), ('result', '0')]

# 浏览器下载与播放共用流式代理，验证中文文件名、Range 和无磁盘写入。
entry = {'song_info': SimpleNamespace(download_url='https://example.com/song',
         song_name='测试曲目', singers='歌手', ext='mp3'), 'headers': {}, 'cookies': {}}
with app.app.test_client() as client, patch.object(app.REGISTRY, 'get', return_value=entry), \
        patch.object(app.requests, 'get') as get, patch('builtins.open', side_effect=AssertionError('禁止落盘')):
    for route in ('download', 'stream'):
        upstream = Mock(status_code=206, headers={'Content-Length': '3', 'Content-Range': 'bytes 0-2/9'})
        upstream.iter_content.return_value = iter([b'abc'])
        get.return_value = upstream
        response = client.get(f'/api/{route}/test', headers={'Range': 'bytes=0-2'})
        assert response.status_code == 206 and response.data == b'abc'
        assert get.call_args.kwargs['stream'] is True
        assert get.call_args.kwargs['headers']['Range'] == 'bytes=0-2'
        assert response.headers['Content-Range'] == 'bytes 0-2/9'
        if route == 'download':
            assert '测试曲目 - 歌手.mp3' in unquote(response.headers['Content-Disposition'])
            assert response.headers['Content-Disposition'].startswith('attachment;')
        else:
            assert 'Content-Disposition' not in response.headers
        upstream.close.assert_called_once()
        response.close()
    get.return_value = Mock(status_code=403)
    response = client.get('/api/download/test')
    assert response.status_code == 403 and 'Content-Disposition' not in response.headers
    get.return_value.close.assert_called_once()

print('网页路由、搜索兼容性和浏览器流式下载检查通过')

# ZIP 使用真实解包校验；禁止任何文件落盘，覆盖重复名称、上游失败和半途断开。
entry['source'] = 'ITunesMusicClient'
entry['album_token'] = 'album1'
entry['song_info'].album = '三国演义：全集/选集'
def broken_audio():
    yield b'partial'
    raise app.requests.ConnectionError('test')

with app.app.test_client() as client, patch.object(app.REGISTRY, 'get', return_value=entry), \
        patch.object(app.requests, 'get') as get, patch('builtins.open', side_effect=AssertionError('禁止落盘')):
    first = Mock(status_code=200, headers={})
    first.iter_content.return_value = iter([b'abc', b'def'])
    failed = Mock(status_code=403)
    partial = Mock(status_code=200, headers={})
    partial.iter_content.return_value = broken_audio()
    get.side_effect = [first, failed, partial]
    batch_id = 'a' * 32
    with patch.object(app.time, 'localtime', return_value=(2026, 12, 6, 14, 30, 22, 6, 340, -1)):
        response = client.post('/api/download-batch', data={'tokens': ['a', 'a', 'b', 'c'], 'batch_id': batch_id})
        zip_data = response.data
    assert response.status_code == 200 and response.mimetype == 'application/zip'
    assert unquote(response.headers['Content-Disposition']).endswith("filename*=UTF-8''三国演义：全集选集-1-3.zip")
    with zipfile.ZipFile(io.BytesIO(zip_data)) as archive:
        assert archive.testzip() is None
        assert all(info.date_time == (2026, 12, 6, 14, 30, 22) for info in archive.infolist())
        names = archive.namelist()
        assert len(names) == 3 and names[0].startswith('001 - ')
        assert archive.read(names[0]) == b'abcdef'
        assert archive.read(names[1]) == b'partial'
        errors = archive.read('下载失败清单.txt').decode('utf-8')
        assert '002 - ' in errors and '003 - ' in errors and '不完整' in errors
    for upstream in (first, failed, partial):
        upstream.close.assert_called_once()
    assert get.call_count == 3
    state = client.get(f'/api/download-batch/{batch_id}/progress').json
    assert state['state'] == 'done' and state['processed'] == 3 and state['failed'] == 2
    assert state['received'] == 13
    assert app.BATCH_PROGRESS[batch_id]['failed_indices'] == [1, 2]
    with patch.object(app, 'stream_audio_zip', return_value=iter([b'retry'])) as retry_stream, \
            patch.object(app.REGISTRY, 'get', return_value=entry) as retry_get:
        retry = client.post('/api/download-batch', data={'retry_of': batch_id})
        assert retry.status_code == 200 and retry.data == b'retry'
        assert [call.args[0] for call in retry_get.call_args_list] == ['b', 'c']
        assert len(retry_stream.call_args.args[0]) == 2
        assert '-重试.zip' in unquote(retry.headers['Content-Disposition'])
    assert client.post('/api/download-batch', data={'retry_of': 'missing'}).status_code == 400
    for positions, suffix in [([501, 502, 503], '-501-503.zip'), ([2, 8], '-2-8-选2集.zip'), ([900], '-900-900.zip')]:
        indexed = {str(i): dict(entry, album_index=i) for i in positions}
        with patch.object(app.REGISTRY, 'get', side_effect=indexed.get), \
                patch.object(app, 'stream_audio_zip', return_value=iter([b'zip'])):
            selected = client.post('/api/download-batch', data={'tokens': list(indexed)})
            assert selected.status_code == 200 and selected.data == b'zip'
            assert unquote(selected.headers['Content-Disposition']).endswith(suffix)
    assert client.get('/api/download-batch/missing/progress').status_code == 404
    assert client.post('/api/download-batch', data={'tokens': ['a'], 'batch_id': 'bad'}).status_code == 400
    assert client.post('/api/download-batch', data={'tokens': ['a'], 'batch_id': batch_id}).status_code == 409
    assert client.post('/api/download-batch').status_code == 400
    with patch.object(app, 'stream_audio_zip', return_value=iter([b'zip'])) as stream_zip:
        large = client.post('/api/download-batch', data={'tokens': [f'{i:016x}' for i in range(3000)]})
        assert large.status_code == 200 and large.data == b'zip'
        assert len(stream_zip.call_args.args[0]) == 3000
    entry['source'] = 'QQMusicClient'
    assert client.post('/api/download-batch', data={'tokens': ['a']}).status_code == 400
with app.app.test_client() as client, patch.object(app.REGISTRY, 'get', return_value=None):
    assert client.post('/api/download-batch', data={'tokens': ['expired']}).status_code == 404

# 预读首块验证内容，取消下载仍关闭上游连接。
upstream = Mock(status_code=200, headers={})
upstream.iter_content.return_value = iter([b'chunk'])
with patch.object(app.requests, 'get', return_value=upstream):
    stream = app.stream_audio_zip([entry])
    assert next(stream).startswith(b'PK')
    upstream.iter_content.assert_called_once()
    stream.close()
    upstream.close.assert_called_once()
print('ZIP 流式下载、失败清单、请求校验及取消清理检查通过')

entry['source'] = 'ITunesMusicClient'
for mime, body in [('text/html', b'error'), ('application/octet-stream', b'  <!DOCTYPE html><html>denied</html>'), ('application/json', b'{"error":403}')]:
    with app.app.test_client() as client, patch.object(app.REGISTRY, 'get', return_value=entry), patch.object(app.requests, 'get') as get:
        for route in ('download', 'stream'):
            upstream = Mock(status_code=200, headers={'Content-Type': mime})
            upstream.iter_content.return_value = iter([body])
            get.return_value = upstream
            response = client.get(f'/api/{route}/test')
            assert response.status_code == 502 and 'Content-Disposition' not in response.headers
            upstream.close.assert_called_once()
        upstream = Mock(status_code=200, headers={'Content-Type': mime})
        upstream.iter_content.return_value = iter([body])
        get.return_value = upstream
        response = client.post('/api/download-batch', data={'tokens': ['test']})
        with zipfile.ZipFile(io.BytesIO(response.data)) as archive:
            assert archive.namelist() == ['下载失败清单.txt']
        upstream.close.assert_called_once()
print('HTML 与 JSON 错误页不会作为单集附件或 ZIP 音频保存')

# 网页取消正在传输的任务：不请求后续单集，关闭当前连接，保留明确的取消说明。
with patch.object(app.REGISTRY, 'get', return_value=entry), patch.object(app.requests, 'get') as get:
    upstream = Mock(status_code=200, headers={})
    upstream.iter_content.return_value = iter([b'first', b'second'])
    get.return_value = upstream
    client = app.app.test_client()
    batch_id = 'c' * 32
    response = client.post('/api/download-batch', data={'tokens': ['one', 'two'], 'batch_id': batch_id}, buffered=False)
    cancel = client.post(f'/api/download-batch/{batch_id}/cancel', json={})
    assert cancel.json['state'] == 'cancelling'
    with zipfile.ZipFile(io.BytesIO(response.data)) as archive:
        assert '打包已取消.txt' in archive.namelist()
        assert '下载失败清单.txt' in archive.namelist()
    assert get.call_count == 1
    upstream.close.assert_called_once()
    assert app.BATCH_PROGRESS[batch_id]['state'] == 'cancelled'
    assert client.post(f'/api/download-batch/{batch_id}/cancel', json={}).json['state'] == 'cancelled'
    assert client.post('/api/download-batch/missing/cancel', json={}).status_code == 404
    assert client.post(f'/api/download-batch/{batch_id}/cancel').status_code == 400
print('主动取消停止后续下载、关闭连接并生成取消说明检查通过')
