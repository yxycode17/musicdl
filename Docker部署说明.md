# Linux amd64 / arm64 镜像

本地构建生成 `yxy2099/musicdl:v2.5.1-amd64` 和 `yxy2099/musicdl:v2.5.1-arm64`，包含网页版、Python 3.13、锁定版本的 Python 依赖、Node.js 和 FFmpeg。发布后，`yxy2099/musicdl:v2.5.1` 和 `yxy2099/musicdl:latest` 指向同一个多架构索引。Docker 按宿主机架构自动选择，DS224+ 使用 amd64，Apple 芯片 Mac 使用 arm64。

## 构建

在项目根目录执行，Apple 芯片 Mac 同样适用。当前 Mac 使用经典镜像存储，先分别构建并载入两个架构，发布时合并标签：

```sh
docker buildx build --platform linux/amd64 --load -t yxy2099/musicdl:v2.5.1-amd64 .
docker buildx build --platform linux/arm64 --load -t yxy2099/musicdl:v2.5.1-arm64 .
```

要在 Mac 上把两个架构合并到同一个本地 OCI 镜像包，使用支持多架构的 Buildx 构建器执行以下命令。经典镜像存储中仍会显示两个单架构标签，合并后的索引保存在镜像包内。

```sh
docker buildx build --platform linux/amd64,linux/arm64 --provenance=false --output type=oci,dest=musicdl-v2.5.1.oci.tar -t yxy2099/musicdl:v2.5.1 .
shasum -a 256 musicdl-v2.5.1.oci.tar > musicdl-v2.5.1.oci.tar.sha256
```

若依赖下载较慢，可追加 `--build-arg PIP_INDEX_URL=https://pypi.tuna.tsinghua.edu.cn/simple --build-arg DEBIAN_MIRROR=mirrors.tuna.tsinghua.edu.cn`。

## 运行

```sh
docker compose up -d
```

默认打开 http://宿主机IP:8088 。容器内部端口为 5000，外部端口在创建容器时自定义。

Compose：在 `compose.yaml` 同目录创建 `.env`，写入 `MUSICDL_PORT=9000`，然后启动，即可通过 9000 端口访问。修改后执行 `docker compose up -d` 会重建端口映射。

命令行也可直接指定：

```sh
docker run -d --name musicdl --restart unless-stopped -p 9000:5000 yxy2099/musicdl:latest
```

群晖创建容器时，在端口设置中填写所需的“本地端口”，对应“容器端口”填 5000。

在 DS224+ 上，可在 Container Manager 的“项目”中导入 `compose.yaml`。先通过镜像导入功能加载 `musicdl-linux-amd64.tar`，再启动项目，无需在 NAS 上重新安装 Python 或构建依赖。网页没有账号认证，仅用于可信局域网。

网页分为音乐和有声两个独立分类，平台使用复选框，搜索结果为对应分类的标准表格。有声专辑可进入详情页列出单集，在详情页勾选或全选后下载 ZIP；搜索结果不提供批量下载。单条下载返回原音频。下载由浏览器管理，后端只流式转发，不保存音频或 ZIP 到容器目录。源码更新后需重新构建镜像，已有 v1.0 镜像不会自动包含后续修改。

## 自定义数据目录

容器 `/data` 存放 musicdl 运行日志、缓存、工作目录和播放队列，不用于保存网页下载的音乐。默认使用 Docker 命名卷 `musicdl-data`。队列保存在 `/data/queues`，重建容器时保留数据卷和浏览器的 `musicdl_queue` Cookie 即可恢复。

网页平台登录凭据保存在 `/data/accounts/accounts.json`。在 DSM 中将同一个宿主机目录持续挂载到 `/data`，更新或重建容器时即可保留账号；只有浏览器缓存不能持久化服务器账号。目录需允许容器用户写入。账号凭据不打包进镜像，备份 `/data` 时也应保护这份凭据文件。网页提供喜马拉雅扫码、蜻蜓 FM 手机号密码以及四个有声平台的 Cookie 导入；所有访问者共用账号，平台登录不替代网站自身访问控制。

在 `compose.yaml` 同目录的 `.env` 中配置 NAS 路径与端口，例如：

```dotenv
MUSICDL_PORT=9000
MUSICDL_DATA_PATH=/volume1/docker/musicdl/data
MUSICDL_UID=10001
MUSICDL_GID=10001
```

先创建宿主机目录，确保配置的 UID/GID 对其有读写权限；也可将 UID/GID 改成 NAS 上已有用户的值（用 `id 用户名` 查看）。Container Manager 手动创建时，将选定文件夹挂载到 `/data` 即可。

日志在 `/data/state/musicdl/log` 下，缓存根目录为 `/data/cache`，工作目录为 `/data/musicdl_outputs`。不需持久化时可以不挂载 `/data`；删除容器会同时丢弃这些运行数据。音乐文件仍由浏览器保存到用户选择的位置。

停止：`docker compose down`。查看日志：`docker compose logs -f`。

## 导出到其他机器

```sh
docker save -o musicdl-linux-amd64.tar yxy2099/musicdl:v2.5.1-amd64
```

在目标 Linux amd64 机器执行 `docker load -i musicdl-linux-amd64.tar`，然后将 Compose 的 `image` 改为 `yxy2099/musicdl:v2.5.1-amd64`。arm64 可按同样方式导出和导入对应架构标签。

构建过程会运行 `check_local.py`、`check_albums.py`、`check_accounts.py` 和 `check_search.py`，检查搜索兼容性、专辑目录、浏览器流式下载及账号持久化。依赖锁文件为 `requirements-web.lock`。

## Docker Hub

发布后可拉取固定版本：`docker pull yxy2099/musicdl:v2.5.1`；拉取最新版本：`docker pull yxy2099/musicdl:latest`。

在 Mac 本机终端执行发布脚本（使用 Docker Desktop 已登录的凭据）：

```sh
sh /Users/yuxiyang/MusicDL-v2.5.1/publish-v2.5.1.sh
```

脚本先推送 `v2.5.1-amd64` 和 `v2.5.1-arm64`，全部成功后才创建统一的 `v2.5.1` 和 `latest` 多架构标签。仅在 Docker Desktop 中分别推送两个架构镜像不会自动合并；仍需运行脚本中的 `docker buildx imagetools create`。可重复运行脚本，已上传的层会复用。完成发布后再在 NAS 拉取 `v2.5.1` 或 `latest`；构建本地架构标签不会更新远程 `latest`。
