"""python check_albums.py：专辑搜索、分页、按需解析和同专辑 ZIP 边界。"""
from types import SimpleNamespace
from unittest.mock import Mock, patch
import albums
import app


fixtures = [
    ('XimalayaMusicClient', 'album', {'docs': [{'id': 1, 'title': '专辑甲'}]}),
    ('QingtingMusicClient', 'album', {'data': {'data': [{'id': 1, 'title': '专辑甲', 'type': 'channel_ondemand'}]}}),
    ('LRTSMusicClient', 'book', {'data': {'bookResult': {'list': [{'id': 1, 'name': '专辑甲', 'sections': 2}]}}}),
    ('LizhiMusicClient', 'album', [{'voiceExProperty': {'payPlaySheet': {'payPlaySheetId': 1, 'payPlaySheetName': '专辑甲'}}}]),
    ('ITunesMusicClient', 'podcast', {'results': [{'collectionId': 1, 'collectionName': '专辑甲', 'feedUrl': 'https://example.com/feed'}]}),
]
captured = {}
for source, kind, data in fixtures:
    results = []
    albums._capture_albums(source, kind, data, song_infos=results)
    assert len(results) == 1 and results[0].song_name == '专辑甲'
    assert not results[0].download_url
    captured[source] = results[0]

album = captured['XimalayaMusicClient']
client = Mock(source='XimalayaMusicClient')
pages = [{'data': {'list': [{'id': 11, 'title': '第一集'}], 'maxPageId': 2}},
         {'data': {'list': [{'id': 12, 'title': '第二集'}], 'maxPageId': 2}}]
with patch.object(albums, '_json', side_effect=pages) as get:
    episodes, note = albums.list_episodes(client, album)
    assert [e.identifier for e in episodes] == ['11', '12'] and get.call_count == 2
    assert all(not e.download_url for e in episodes)
client.audio_link_tester.test.assert_not_called()
html_result = albums.SongInfo(download_url='https://example.com/error.html', ext='html', download_url_status={'ok': True})
audio_result = albums.SongInfo(download_url='https://example.com/audio.mp3', ext='mp3', download_url_status={'ok': True})
client._parsewithofficialapiv2.return_value = html_result
client._parsewithofficialapiv1.return_value = audio_result
assert albums.resolve_episode(client, episodes[0]) is audio_result
client._parsewithofficialapiv1.return_value = html_result
try:
    albums.resolve_episode(client, episodes[0])
    raise AssertionError('不得接受 HTML 链接')
except ValueError:
    pass
with patch.object(albums, '_json', side_effect=[pages[0], pages[0]]):
    try:
        albums.list_episodes(client, album)
        raise AssertionError('重复分页必须报错')
    except ValueError:
        pass
album.web_album['raw']['tracks'] = 3
with patch.object(albums, '_json', side_effect=pages):
    assert '不完整' in albums.list_episodes(client, album)[1]

rss = b'<rss><channel><item><title>one</title><enclosure url="https://example.com/1.mp3"/></item><item><title>two</title></item></channel></rss>'
rss_client = Mock(source='ITunesMusicClient')
rss_client.get.return_value = Mock(content=rss)
itunes_tracks, note = albums.list_episodes(rss_client, captured['ITunesMusicClient'])
assert len(itunes_tracks) == 2 and '历史' in note  # 无音频地址的目录项也不隐藏。

fake_client = SimpleNamespace(default_download_headers={}, default_download_cookies={})
with patch.object(app.MANAGER, 'client', return_value=fake_client), \
        patch.object(app, 'list_episodes', return_value=(episodes, '目录测试')) as listing:
    token = app.REGISTRY.add(album, 'XimalayaMusicClient')
    with app.app.test_client() as web:
        payload = web.get(f'/api/album/{token}').json
        assert payload['album']['kind'] == 'album' and len(payload['tracks']) == 2
        assert [app.REGISTRY.get(track['token'])['album_index'] for track in payload['tracks']] == [1, 2]
        web.get(f'/api/album/{token}')
        assert listing.call_count == 1
        web.get(f'/api/album/{token}?refresh=1')
        assert listing.call_count == 2
        episode_entry = app.REGISTRY.get(payload['tracks'][0]['token'])
        assert episode_entry['album_token'] == token
        resolved = albums.SongInfo(source='XimalayaMusicClient', download_url='https://example.com/1.mp3', ext='mp3')
        with patch.object(app, 'resolve_episode', return_value=resolved) as resolve:
            app.resolved_entry(episode_entry)
            app.resolved_entry(episode_entry)
            assert resolve.call_count == 1 and episode_entry['song_info'].song_name == '第一集'
        other = app.REGISTRY.add(episodes[1], 'XimalayaMusicClient')
        assert web.post('/api/download-batch', data={'tokens': [other]}).status_code == 400
        app.REGISTRY.get(other)['album_token'] = 'another-album'
        assert web.post('/api/download-batch', data={'tokens': [payload['tracks'][0]['token'], other]}).status_code == 400
        assert web.get('/api/album/missing').status_code == 404
print('专辑目录、分页完整性、按需解析和批量下载边界检查通过')
