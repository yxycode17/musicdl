"""验证网页路由及四个音乐源的搜索调用兼容性，不访问外网。"""
import inspect
from unittest.mock import Mock, patch
from types import SimpleNamespace
from urllib.parse import unquote

import app
from musicdl.modules.sources.migu import MiguMusicClient
from musicdl.modules.sources.netease import NeteaseMusicClient
from musicdl.modules.sources.kuwo import KuwoMusicClient
from musicdl.modules.sources.qq import QQMusicClient


for cls in (MiguMusicClient, NeteaseMusicClient, KuwoMusicClient, QQMusicClient):
    signature = inspect.signature(cls._search)
    received = []

    def search(**kwargs):
        signature.bind(None, **kwargs)
        received.append(kwargs)

    app._safe_search(Mock(_search=search), '测试', 'https://example.com', [], app._NullProgress())
    assert received, f'{cls.__name__} 搜索参数不兼容'

with app.app.test_client() as client:
    assert client.get('/').status_code == 200
    assert len(client.get('/api/sources').json) == 4
    assert client.get('/api/search?q=').status_code == 400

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
