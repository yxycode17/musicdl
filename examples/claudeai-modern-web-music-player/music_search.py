"""网页搜索提取曲目信息和音质大小，预解析、播放与下载共用平台解析器。"""
import math
import re
from contextlib import suppress

from musicdl.modules.utils import AudioLinkTester, SongInfo, SongInfoUtils, legalizestring, resp2json, safeextractfromdict


RESULT_PATHS = {
    'QQMusicClient': ('music.search.SearchCgiService.DoSearchForQQMusicMobile', 'data', 'body', 'item_song'),
    'KuwoMusicClient': ('abslist',),
    'MiguMusicClient': ('songResultData', 'result'),
    'NeteaseMusicClient': ('result', 'songs'),
    'KugouMusicClient': ('data', 'lists'),
    'SodaMusicClient': ('result_groups', 0, 'data'),
}


def display_size(song):
    """优先显示实际大小，音质未选定时显示平台提供的范围。"""
    if song.file_size and song.file_size != 'NULL':
        return str(song.file_size)
    raw = getattr(song, 'web_music', None) or getattr(song, 'web_episode', {}).get('raw') or {}
    if song.file_size_bytes:
        values = [song.file_size_bytes]
    elif song.source == 'QQMusicClient':
        info = raw.get('file') if isinstance(raw.get('file'), dict) else {}
        values = [v for k, v in info.items() if k.startswith('size_') and k != 'size_try']
    elif song.source == 'KuwoMusicClient':
        values = [float(n) * 1048576 for n in re.findall(r'size:(\d+(?:\.\d+)?)mb', str(raw.get('MINFO')), re.I)]
    elif song.source == 'NeteaseMusicClient':
        values = [raw[k].get('size') for k in ('l', 'm', 'h', 'sq', 'hr') if isinstance(raw.get(k), dict)]
    elif song.source == 'KugouMusicClient':
        values = [raw.get(k) for k in ('FileSize', 'HQFileSize', 'SQFileSize', 'ResFileSize', 'SuperFileSize')]
    elif song.source == 'MiguMusicClient':
        values = [item.get('size') for k in ('newRateFormats', 'rateFormats') for item in raw.get(k) or [] if isinstance(item, dict)]
    else:
        info = raw.get('voiceInfo') or safeextractfromdict(raw, ['entity', 'track']) or raw
        values = [info.get(k) for k in ('fileSize', 'file_size', 'filesize', 'size', 'size32', 'size64')]
    sizes = []
    for value in values:
        with suppress(TypeError, ValueError, OverflowError):
            size = round(float(value) / 1048576, 2)
            if size > 0 and math.isfinite(size):
                sizes.append(size)
    if not sizes:
        return ''
    low, high = min(sizes), max(sizes)
    if low != high:
        return f'参考 {low:g}–{high:g} MB'
    return f'参考 {low:g} MB' if hasattr(song, 'web_music') else f'{low:g} MB'


def search_songs(client, url):
    if isinstance(url, dict):
        params = {k: v for k, v in url.items() if k not in ('url', 'page_no', 'page')}
        response = client.post(url['url'], **params)
    else:
        response = client.get(url)
    response.raise_for_status()
    for raw in safeextractfromdict(resp2json(response), RESULT_PATHS[client.source]) or []:
        # 单条数据缺字段时继续处理同页其他歌曲。
        with suppress(AttributeError, TypeError, ValueError, KeyError):
            song = _metadata(client.source, raw)
            if song.identifier and song.song_name:
                song.web_music = raw
                yield song


def _names(items):
    return ', '.join(x['name'] for x in items or [] if isinstance(x, dict) and x.get('name'))


def _metadata(source, item):
    cover = None
    if source == 'QQMusicClient':
        identifier = item.get('mid') or item.get('songmid')
        title, artists = item.get('title') or item.get('songname'), _names(item.get('singer'))
        album_info = item.get('album') or {}
        album = album_info.get('title') or item.get('albumname')
        if mid := album_info.get('mid') or item.get('albummid'):
            cover = f'https://y.gtimg.cn/music/photo_new/T002R800x800M000{mid}.jpg'
        seconds = item.get('interval')
    elif source == 'KuwoMusicClient':
        identifier = str(item.get('MUSICRID') or item.get('musicrid') or '').removeprefix('MUSIC_')
        title = item.get('SONGNAME') or item.get('name') or item.get('songName')
        artists, album = item.get('ARTIST') or item.get('artist'), item.get('ALBUM') or item.get('album')
        cover = item.get('hts_MVPIC') or item.get('albumpic') or item.get('pic')
        seconds = item.get('DURATION') or item.get('duration')
    elif source == 'NeteaseMusicClient':
        identifier, title, artists = item.get('id'), item.get('name'), _names(item.get('ar'))
        album_info = item.get('al') or {}
        album, cover = album_info.get('name'), album_info.get('picUrl')
        seconds = float(item.get('dt') or 0) / 1000
    elif source == 'KugouMusicClient':
        identifier = item.get('FileHash') or item.get('hash')
        title = item.get('SongName') or item.get('songname') or item.get('FileName')
        artists = item.get('SingerName') or item.get('singername') or _names(item.get('Singers'))
        album = item.get('AlbumName') or item.get('album_name')
        cover = safeextractfromdict(item, ['trans_param', 'union_cover']) or item.get('Image')
        seconds = item.get('Duration') or item.get('duration')
    elif source == 'MiguMusicClient':
        identifier, title = item.get('contentId'), item.get('name') or item.get('songName')
        artists = _names(item.get('singers') or item.get('singerList'))
        album = item.get('album') or _names(item.get('albums'))
        cover = safeextractfromdict(item, ['imgItems', -1, 'img']) or item.get('img3')
        seconds = item.get('duration')
    elif source == 'SodaMusicClient':
        track = item['entity']['track']
        identifier, title, artists = track.get('id'), track.get('name'), _names(track.get('artists'))
        album = safeextractfromdict(track, ['album', 'name'])
        image = safeextractfromdict(track, ['album', 'url_cover']) or {}
        if image.get('urls') and image.get('uri'):
            cover = image['urls'][0] + image['uri'] + '~c5_500x500.jpg'
        seconds = float(track.get('duration') or 0) / 1000
    return SongInfo(source=source, identifier=str(identifier or ''), song_name=legalizestring(title, replace_null_string=''),
                    singers=legalizestring(artists, replace_null_string=''), album=legalizestring(album, replace_null_string=''),
                    cover_url=cover, duration=SongInfoUtils.seconds2hms(seconds) if seconds else None)


def resolve_song(client, raw, *, preview=False):
    if client.source == 'SodaMusicClient':
        official = client._parsewithofficialvipapiv1 if client.soda_auth_info else client._parsewithofficialnonvipapiv1
    else:
        official = client._parsewithofficialapiv1
    # 优先使用平台接口，避免每次点播都先等多个后备接口。
    # 自动预解析只访问平台接口，避免部分后备接口提前下载整首音频。
    for parse in (official, None if preview else getattr(client, '_parsewiththirdpartapis', None)):
        if parse:
            with suppress(Exception):
                song = parse(search_result=raw, request_overrides={})
                if song.with_valid_download_url and AudioLinkTester.isvalidaudioext(song.ext):
                    return song
    raise ValueError('音频解析暂不可用')
