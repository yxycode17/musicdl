FROM python:3.13-slim-bookworm

ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 PYTHONUTF8=1 \
    HOST=0.0.0.0 PORT=5000 HOME=/app

WORKDIR /app
ARG DEBIAN_MIRROR=deb.debian.org
RUN sed -i "s|http://deb.debian.org|https://${DEBIAN_MIRROR}|g" /etc/apt/sources.list.d/debian.sources \
    && apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg ca-certificates libatomic1 \
    && rm -rf /var/lib/apt/lists/*

ARG PIP_INDEX_URL=https://pypi.org/simple
COPY requirements.txt requirements-web.lock ./
RUN pip install --no-cache-dir -r requirements-web.lock

COPY setup.py README.md LICENSE ./
COPY musicdl ./musicdl
RUN pip install --no-cache-dir --no-deps --no-build-isolation .
COPY examples/claudeai-modern-web-music-player /app/web
COPY scripts/build_cookies_for_ximalaya.py scripts/build_cookies_for_qingtingfm.py /app/scripts/
RUN python /app/web/check_local.py \
    && python /app/web/check_albums.py \
    && python /app/web/check_accounts.py \
    && python /app/web/check_search.py \
    && useradd --uid 10001 --user-group --no-create-home musicdl \
    && mkdir -p /data \
    && chown -R musicdl:musicdl /app /data

ENV HOME=/data MUSICDL_DATA_DIR=/data XDG_CACHE_HOME=/data/cache XDG_STATE_HOME=/data/state
USER musicdl
WORKDIR /app/web
EXPOSE 5000
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s \
    CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:5000/api/sources', timeout=3)"
CMD ["python", "app.py"]
