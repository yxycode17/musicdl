"""离线检查搜索翻页、音乐按需解析及已解析音频的 Range 下载。"""
import json
import threading
from pathlib import Path
from tempfile import TemporaryDirectory
from requests import Response
from types import SimpleNamespace
from unittest.mock import Mock, patch
import app
from musicdl.modules.utils import SongInfo


class Pages:
    source = 'XimalayaMusicClient'
    search_size_per_source = 20

    def _constructsearchurls(self, **kwargs):
        return [(kind, page) for kind in ('album', 'track')
                for page in range(1, self.search_size_per_source // self.search_size_per_page + 1)]


original = Pages()
assert app.search_page(original, '测试', 3)[1] == [('album', 3), ('track', 3)]
assert original.search_size_per_source == 20
assert app.search_page(SimpleNamespace(source='ITunesMusicClient'), '测试', 2)[1] == []

# 搜索阶段不解析地址，缺字段的记录不影响其余 20 条。播放和下载复用首次解析。
qq = Mock(source='QQMusicClient', default_download_headers={}, default_download_cookies={})
response = Response()
response.status_code = 200
items = [dict(mid=str(i), title=f'歌{i}', singer=[{'name': '歌手'}], interval=120) for i in range(20)]
items[0]['file'] = dict(size_128mp3=1048576, size_flac=2097152, size_try=65536, size_ape=0)
response._content = json.dumps({'music.search.SearchCgiService.DoSearchForQQMusicMobile':
                                {'data': {'body': {'item_song': [None, {}] + items}}}}).encode()
qq.post.return_value = response
bucket = []
app._safe_search(qq, '测试', {'url': 'https://example.com', 'page_no': 1, 'data': b'q'}, bucket, app._NullProgress())
assert [song.identifier for song in bucket] == [str(i) for i in range(20)]
assert bucket[0].duration == '00:02:00' and bucket[0].singers == '歌手'
assert app._track_payload(bucket[0], 'test')['file_size'] == '参考 1–2 MB'
assert not app._track_payload(bucket[1], 'test')['file_size']
for source, raw in [
    ('Kuwo', {'MINFO': 'format:flac,size:2.00Mb;format:mp3,size:1.00Mb'}),
    ('Netease', {'h': {'size': 2097152}, 'l': {'size': 1048576}, 'sq': None}),
    ('Kugou', {'FileSize': 1048576, 'HQFileSize': 2097152}),
    ('Migu', {'rateFormats': [{'size': '1048576'}, {'size': 'bad'}, {'size': '2097152'}]}),
]:
    song = SongInfo(source=source + 'MusicClient')
    song.web_music = raw
    assert app.display_size(song) == '参考 1–2 MB'
assert app.display_size(SongInfo(file_size='NULL', file_size_bytes=1048576)) == '1 MB'
qq._parsewithofficialapiv1.assert_not_called()
qq._parsewiththirdpartapis.assert_not_called()
qq._parsewithofficialapiv1.return_value = SongInfo(source=qq.source, ext='flac', file_size='2 MB', downloaded_contents=b'ID3test')
with patch.object(app.MANAGER, 'client', return_value=qq), app.app.test_client() as browser:
    token = app.REGISTRY.add(bucket[0], qq.source)
    assert app._track_payload(bucket[0], token)['needs_resolution']
    prepared = browser.post('/api/prepare/' + token).json
    assert prepared['ok'] and prepared['lossless'] and prepared['file_size'] == '2 MB'
    assert browser.get('/api/stream/' + token).data == b'ID3test'
    assert browser.get('/api/download/' + token).data == b'ID3test'
qq._parsewithofficialapiv1.assert_called_once()
qq._parsewiththirdpartapis.assert_not_called()
print('音乐搜索完整返回、按需解析及播放下载复用检查通过')

# 搜索时先返回已解析的实际大小，预解析失败仍保留候选，点击后才尝试后备接口。
qq._parsewithofficialapiv1.reset_mock()
def preview(search_result, request_overrides):
    if search_result['mid'] == '1':
        raise ValueError('失败')
    return qq._parsewithofficialapiv1.return_value


qq._parsewithofficialapiv1.side_effect = preview
with patch.object(app.MANAGER, 'client', return_value=qq), patch.object(app, 'search_page', return_value=(qq, ['url'])), \
        patch.object(app, '_safe_search', side_effect=lambda c, k, u, b, p: b.extend(bucket[:2])), app.app.test_client() as web:
    def results():
        return [json.loads(event.split('data: ')[1]) for event in app.search_stream('测试', [qq.source])
                if event.startswith('event: result')]
    first, second_track = results()
    assert first['identifier'] == '0' and first['file_size'] == '2 MB' and not first['needs_resolution']
    assert second_track['identifier'] == '1' and second_track['needs_resolution']
    assert web.get('/api/stream/' + first['token']).data == b'ID3test'
    assert web.get('/api/download/' + first['token']).data == b'ID3test'
    with patch.object(app, 'PREPARE_WAIT', 0):
        assert all(t['needs_resolution'] for t in results())
    assert qq._parsewithofficialapiv1.call_count == 2
    qq._parsewiththirdpartapis.assert_not_called()
qq._parsewithofficialapiv1.side_effect = None
print('搜索预解析、实际大小、失败保留、超时回退及播放下载直接复用检查通过')

# 服务重启后重新分配 token，按保存顺序恢复歌曲与单集，不复用失效的音频地址。
with TemporaryDirectory() as tmp, patch.object(app, 'QUEUE_DIR', Path(tmp)), \
        patch.object(app.MANAGER, 'client', return_value=qq), app.app.test_client() as browser:
    episode = SongInfo(source='XimalayaMusicClient', identifier='123', song_name='第一集')
    episode.web_episode = {'kind': 'track', 'raw': {'id': 123}}
    second = app.REGISTRY.add(episode, episode.source)
    initial = browser.get('/api/queue')
    assert initial.json == []
    headers = {'If-Match': initial.headers['ETag']}
    saved = browser.put('/api/queue', json=[token, second], headers=headers)
    assert saved.status_code == 200
    assert browser.put('/api/queue', json=[], headers=headers).status_code == 412
    assert browser.put('/api/queue', json=[{'url': 'fake'}], headers=headers).status_code == 400
    assert app.app.test_client().get('/api/queue').json == []
    with patch.object(app, 'REGISTRY', app.TrackRegistry()):
        restored = browser.get('/api/queue')
        song, track = restored.json
        assert song['song_name'] == '歌0' and track['song_name'] == '第一集'
        assert song['file_size'] == '参考 1–2 MB'
        assert song['token'] != token and song['needs_resolution'] and track['needs_resolution']
        assert browser.get('/api/stream/' + song['token']).data == b'ID3test'
        assert app.REGISTRY.get(track['token'])['song_info'].web_episode == episode.web_episode
        headers = {'If-Match': restored.headers['ETag']}
        assert browser.put('/api/queue', json=[token], headers=headers).status_code == 409
        assert len(browser.get('/api/queue').json) == 2
        assert browser.put('/api/queue', json=[], headers=headers).status_code == 200
        assert browser.get('/api/queue').json == [] and not list(Path(tmp).iterdir())
print('队列跨重启恢复、浏览器隔离、旧页面冲突保护及手动清空检查通过')

# YouTube 只有累计 limit，没有页码；第二页应截取 21 至 40，不再解析前页音频。
class YouTubePages:
    source = 'YouTubeMusicClient'

    def _constructsearchurls(self, keyword, rule, request_overrides):
        assert rule == {'filter': 'songs'}
        return [{'candidate_apis': [
            {'method': 'ytmusicapi', 'api': lambda limit: [dict(videoId=str(i), title=f'曲目{i}', resultType='song', artists=[{'name': '歌手'}], album={'name': '专辑'}, thumbnails=[{'url': 'https://example.com/cover'}]) for i in range(limit)], 'inputs': {'limit': self.search_size_per_source}},
            {'method': 'rapidapi', 'api': Mock(side_effect=AssertionError('不应使用后备搜索')), 'inputs': {}},
        ]}]

yt, urls = app.search_page(YouTubePages(), '测试', 2)
bucket = []
app._safe_search(yt, '测试', urls[0], bucket, app._NullProgress())
assert len(bucket) == 20 and bucket[0].identifier == '20' and bucket[-1].identifier == '39'
assert bucket[0].album == '专辑' and bucket[0].singers == '歌手'
entry = dict(song_info=bucket[0], source=yt.source, headers={}, cookies={}, lock=threading.Lock())
yt._parsewithofficialapiv1 = Mock(side_effect=RuntimeError('直接解析失败'))
yt._parsewiththirdpartapis = Mock(return_value=SongInfo(source=yt.source, download_url='https://example.com/song', ext='mp3', downloaded_contents=b'ID3youtube'))
with patch.object(app.MANAGER, 'client', return_value=yt), patch.object(app.REGISTRY, 'get', return_value=entry):
    with app.app.test_client() as browser:
        assert browser.post('/api/prepare/youtube').json['ok']
        assert browser.get('/api/download/youtube').data == b'ID3youtube'
        response = browser.get('/api/stream/youtube', headers={'Range': 'bytes=0-2'})
        assert response.status_code == 206 and response.data == b'ID3'
        entry['song_info'].downloaded_contents = b'<!doctype html><html>error</html>'
        assert browser.get('/api/download/youtube').status_code == 502
    yt._parsewithofficialapiv1.assert_called_once()
    yt._parsewiththirdpartapis.assert_called_once()
print('YouTube 翻页、按需解析、失败后备与下载检查通过')
