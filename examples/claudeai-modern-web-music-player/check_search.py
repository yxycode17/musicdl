"""离线检查搜索翻页、YouTube 延迟解析及已解析音频的 Range 下载。"""
import threading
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
        assert browser.post('/api/prepare/youtube').json == {'ok': True}
        assert browser.get('/api/download/youtube').data == b'ID3youtube'
        response = browser.get('/api/stream/youtube', headers={'Range': 'bytes=0-2'})
        assert response.status_code == 206 and response.data == b'ID3'
        entry['song_info'].downloaded_contents = b'<!doctype html><html>error</html>'
        assert browser.get('/api/download/youtube').status_code == 502
    yt._parsewithofficialapiv1.assert_called_once()
    yt._parsewiththirdpartapis.assert_called_once()
print('YouTube 翻页、按需解析、失败后备与下载检查通过')
