#!/bin/sh
# 在 Mac 本机终端执行：sh publish-v2.5.1.sh
# 使用 Docker Desktop 已登录的账号发布两个架构，并生成统一版本标签。
set -eu
export PATH="/Applications/Docker.app/Contents/Resources/bin:$PATH"
docker image inspect yxy2099/musicdl:v2.5.1-amd64 yxy2099/musicdl:v2.5.1-arm64 >/dev/null
docker push yxy2099/musicdl:v2.5.1-amd64
docker push yxy2099/musicdl:v2.5.1-arm64
docker buildx imagetools create \
  --tag yxy2099/musicdl:v2.5.1 \
  --tag yxy2099/musicdl:latest \
  yxy2099/musicdl:v2.5.1-amd64 \
  yxy2099/musicdl:v2.5.1-arm64
docker buildx imagetools inspect yxy2099/musicdl:v2.5.1
