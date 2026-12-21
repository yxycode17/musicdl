"""复用 musicdl 搜索及音频解析；专辑目录独立分页读取，音频按需解析。"""
import copy
import math
import xml.etree.ElementTree as ET
from functools import partial
from urllib.parse import urlparse, parse_qs

from musicdl.modules.utils import SongInfo, SongInfoUtils, AudioLinkTester


def album_search_client(client):
    # 只修改本次搜索的副本，专辑和单集都先返回基本信息。
    clone = copy.copy(client)
    if hasattr(client, '_parsebytrack'):
        clone._parsebytrack = partial(_capture_tracks, client.source)
    for kind in ('album', 'book', 'podcast'):
        name = '_parseby' + kind
        if hasattr(client, name):
            setattr(clone, name, partial(_capture_albums, client.source, kind))
    return clone


def _capture_tracks(source, data, song_infos, **kwargs):
    if source == 'XimalayaMusicClient':
        items = data.get('docs', [])
    elif source == 'QingtingMusicClient':
        items = [item for item in data['data']['data'] if item.get('type') == 'program']
    else:
        items = data or []
    for raw in items:
        info = raw.get('voiceInfo') or raw
        identifier = info.get('voiceId') or info.get('trackId') or info.get('id')
        title = info.get('title') or info.get('name') or info.get('trackName')
        if not identifier or not title:
            continue
        sheet = (raw.get('voiceExProperty') or {}).get('payPlaySheet') or {}
        episode = SongInfo(source=source, identifier=str(identifier), song_name=title,
                           singers=info.get('nickname') or (raw.get('userInfo') or raw.get('podcaster') or {}).get('name'),
                           album=info.get('album_title') or info.get('albumTitle') or info.get('desc') or sheet.get('payPlaySheetName'),
                           cover_url=info.get('cover_path') or info.get('cover') or info.get('imageUrl'),
                           duration=SongInfoUtils.seconds2hms(info.get('duration')) if info.get('duration') else None,
                           raw_data={'search': raw})
        episode.web_episode = {'raw': raw, 'kind': 'track'}
        song_infos.append(episode)


def _capture_albums(source, kind, data, song_infos, **kwargs):
    if source == 'XimalayaMusicClient':
        items = data.get('docs', [])
    elif source == 'QingtingMusicClient':
        items = [x for x in data.get('data', {}).get('data', []) if x.get('type') == 'channel_ondemand']
    elif source == 'LRTSMusicClient':
        items = data.get('data', {}).get(kind + 'Result', {}).get('list', [])
    elif source == 'ITunesMusicClient':
        items = data.get('results', [])
    elif source == 'LizhiMusicClient':
        items = data or []
    else:
        return
    for raw in items:
        sheet = raw.get('voiceExProperty', {}).get('payPlaySheet', {}) or {}
        identifier = raw.get('collectionId') or sheet.get('payPlaySheetId') or raw.get('id')
        if not identifier:
            continue
        title = raw.get('collectionName') or sheet.get('payPlaySheetName') or raw.get('title') or raw.get('name') or str(identifier)
        author = raw.get('artistName') or raw.get('nickname') or raw.get('announcer') or raw.get('nickName') or (raw.get('podcaster') or raw.get('userInfo') or {}).get('name')
        album = SongInfo(source=source, identifier=str(identifier), song_name=title, singers=author,
                         album=title, cover_url=raw.get('cover_path') or raw.get('cover') or raw.get('artworkUrl600'))
        album.web_album = {'kind': kind, 'raw': raw}
        song_infos.append(album)


def _json(client, url):
    response = client.get(url, timeout=(10, 20))
    if response is None:
        raise ValueError('平台未返回专辑目录')
    response.raise_for_status()
    return response.json()


def parent_album(track):
    """只为平台实际提供专辑编号的单集生成入口，不按标题猜测专辑。"""
    raw = (getattr(track, 'raw_data', None) or {}).get('search') or {}
    source = getattr(track, 'source', '')
    identifier = None
    if source == 'XimalayaMusicClient':
        identifier = raw.get('albumId') or raw.get('album_id')
    elif source == 'QingtingMusicClient':
        identifier = parse_qs(urlparse(raw.get('url') or '').query).get('channel_id', [None])[0]
    elif source == 'LizhiMusicClient':
        identifier = ((raw.get('voiceExProperty') or {}).get('payPlaySheet') or {}).get('payPlaySheetId')
    if not identifier or not str(identifier).isdigit():
        return None
    album = SongInfo(source=source, identifier=str(identifier), song_name=track.album or '专辑',
                     singers=track.singers, album=track.album, cover_url=track.cover_url)
    album.web_album = {'kind': 'album', 'raw': {}}
    return album


def list_episodes(client, album):
    """返回所有目录项（包括尚未解析的付费单集），不把部分目录称为全集。"""
    source, identifier = client.source, str(album.identifier)
    if not identifier.isdigit():
        raise ValueError('无效的专辑编号')
    raw, kind = album.web_album['raw'], album.web_album['kind']
    tracks, expected, note = [], 0, ''
    if source == 'XimalayaMusicClient':
        expected = int(raw.get('tracks') or 0)
        page, pages = 1, max(1, math.ceil(expected / 50))
        seen = set()
        while page <= pages:
            try:
                data = _json(client, f'https://mobile.ximalaya.com/mobile/v1/album/track/?albumId={identifier}&pageSize=50&pageId={page}')['data']
                items = data.get('list') or []
                pages = max(pages, int(data.get('maxPageId') or page))
            except Exception:
                data = _json(client, f'https://www.ximalaya.com/revision/play/v1/show?id={identifier}&num={page}&sort=0&size=50&ptype=0')['data']
                items = data.get('tracksAudioPlay') or []
                pages = max(pages, page + 1 if data.get('hasMore') else page)
            new = [t for t in items if str(t.get('trackId') or t.get('id')) not in seen]
            if not new:
                raise ValueError('专辑分页不完整或返回重复页，请稍后重试')
            tracks.extend(new)
            seen.update(str(t.get('trackId') or t.get('id')) for t in new)
            page += 1
    elif source == 'QingtingMusicClient':
        channel = client._getchannelinfo(identifier, {})
        expected = int(channel['data']['program_count'])
        for page in range(1, math.ceil(expected / 100) + 1):
            items = client._listpageprograms(identifier, page=page, page_size=100, request_overrides={})['data']['programs']
            for track in items:
                track['channel_info'] = channel
                track['url'] = f"qingtingfm://app.qingting.fm/playingview?type=ondemand&channel_id={identifier}&program_id={track['id']}"
            tracks.extend(items)
    elif source == 'LRTSMusicClient':
        expected = int(raw.get('sections') or 0)
        if kind == 'book':
            if not expected:
                raise ValueError('平台未提供书籍集数，无法确认完整目录')
            for page in range(1, math.ceil(expected / 50) + 1):
                tracks.extend(_json(client, f'https://m.lrts.me/ajax/getBookMenu?bookId={identifier}&pageNum={page}&pageSize=50&sortType=0')['list'])
        else:
            tracks = _json(client, f'https://m.lrts.me/ajax/getAlbumAudios?ablumnId={identifier}&sortType=0')['list']
        for track in tracks:
            track[kind + '_info'] = raw
    elif source == 'LizhiMusicClient':
        page, seen = 1, set()
        while True:
            data = _json(client, f'https://m.lizhi.fm/vodapi/playsheet/data?id={identifier}&page={page}&count=1000')
            expected = int((data.get('playSheetInfo') or {}).get('voiceNum') or expected)
            items = data.get('voices') or []
            if not items:
                break
            new = [t for t in items if str(t.get('voiceId')) not in seen]
            if not new:
                raise ValueError('平台返回重复目录页，请稍后重试')
            tracks.extend(new)
            seen.update(str(t.get('voiceId')) for t in new)
            if expected and len(tracks) >= expected:
                break
            page += 1
    elif source == 'ITunesMusicClient':
        feed_url = raw.get('feedUrl', '')
        if not feed_url.startswith(('https://', 'http://')):
            raise ValueError('播客未提供 RSS 地址')
        response = client.get(feed_url, timeout=(10, 20))
        response.raise_for_status()
        root = ET.fromstring(response.content)
        for index, item in enumerate(root.findall('./channel/item'), 1):
            enclosure = item.find('enclosure')
            tracks.append({'id': f'{identifier}-{index}', 'title': item.findtext('title') or f'第 {index} 集',
                           'audio_url': enclosure.get('url') if enclosure is not None else '',
                           'file_size': enclosure.get('length') if enclosure is not None else None,
                           'duration_text': item.findtext('{http://www.itunes.com/dtds/podcast-1.0.dtd}duration') or ''})
        note = '仅含当前公开单集，可能不含历史内容。'
    else:
        raise ValueError('该平台暂不支持专辑目录')
    episodes, seen = [], set()
    for index, track in enumerate(tracks, 1):
        track_id = str(track.get('trackId') or track.get('voiceId') or track.get('audioId') or track.get('id') or track.get('sectionId') or '')
        if not track_id or track_id in seen:
            continue
        seen.add(track_id)
        duration = track.get('duration') or track.get('length') or 0
        episode = SongInfo(source=source, identifier=track_id, song_name=track.get('title') or track.get('trackName') or track.get('name') or f'第 {index} 集',
                           singers=album.singers, album=album.song_name, cover_url=album.cover_url,
                           duration=track.get('duration_text') or SongInfoUtils.seconds2hms(duration))
        episode.web_episode = {'raw': track, 'kind': kind, 'index': index}
        episodes.append(episode)
    if expected and len(episodes) < expected:
        note = f'平台标称 {expected} 集，本次返回 {len(episodes)} 集，目录可能不完整，请重试。'
    return episodes, note or '付费或失效内容可能无法播放、下载。'


def resolve_episode(client, episode):
    raw = episode.web_episode['raw']
    source = client.source
    if source == 'XimalayaMusicClient':
        parsers = [client._parsewithofficialapiv2, client._parsewithofficialapiv1]
        if getattr(client, 'default_search_cookies', None):
            parsers.reverse()
        if episode.web_episode['kind'] == 'track':
            parsers.append(client._parsewithtelecomapi)
        result = None
        for parser in parsers:
            try:
                result = parser(search_result=raw, request_overrides={})
                if result.with_valid_download_url and AudioLinkTester.isvalidaudioext(result.ext):
                    break
            except Exception:
                continue
    elif source == 'QingtingMusicClient':
        result = client._parsewithofficialapiv1(search_result=raw, request_overrides={})
    elif source == 'LRTSMusicClient':
        parser = client._parsebookwithofficialapiv1 if episode.web_episode['kind'] == 'book' else client._parsealbumwithofficialapiv1
        result = parser(section_idx=episode.web_episode['index'], search_result=raw, request_overrides={})
    elif source == 'LizhiMusicClient':
        result = client._parsewithofficialapiv1(search_result={'voiceInfo': {'voiceId': episode.identifier}}, request_overrides={})
    else:
        url = raw.get('audio_url') or raw.get('voiceTrack')
        if not isinstance(url, str) or not url.startswith(('https://', 'http://')):
            raise ValueError('此单集未提供音频地址')
        status = client.audio_link_tester.test(url=url, request_overrides={}, renew_session=True)
        result = copy.copy(episode)
        result.download_url = status.get('download_url')
        result.download_url_status = status
        result.ext = status.get('ext') or urlparse(url).path.rsplit('.', 1)[-1]
        result.file_size = status.get('file_size')
    if result is None or not result.with_valid_download_url or not AudioLinkTester.isvalidaudioext(result.ext):
        raise ValueError('单集暂不可用，可能需要账号权限或音频已失效')
    return result
