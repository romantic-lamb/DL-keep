#!/bin/sh
# 자리 지킴이 (DL-keep) — 도커로 도는 드림랜드 옆에 도우미를 켜거나 새 버전으로 바꾼다.
#   sh install-docker.sh            # 드림랜드 컨테이너 이름이 dreamland 일 때
#   sh install-docker.sh 다른이름
# 하는 일: ① 최신 파일을 ~/dl-keep 에 받는다 ② 알림 파일(sw.js)을 드림랜드 폴더에 넣는다 ③ 도우미 컨테이너(dl-keep)를 새로 켠다
# 드림랜드 컨테이너를 새로 만들었을 때(업데이트 등)도 이 파일을 다시 실행하면 된다.
set -e
C=${1:-dreamland}
DIR=${KEEP_DIR:-$HOME/dl-keep}
RAW=https://raw.githubusercontent.com/romantic-lamb/DL-keep/main

mkdir -p "$DIR" && cd "$DIR"
for f in keep-server.js sw.js manifest.json; do curl -fsSL -o "$f" "$RAW/$f?$(date +%s)"; done

P=$(docker exec "$C" printenv PORT 2>/dev/null || true); P=${P:-4173}
ROOT=$(docker exec "$C" pwd)
docker exec "$C" mkdir -p extensions/dl-keep-sw
docker cp sw.js "$C:$ROOT/extensions/dl-keep-sw/sw.js"
docker cp manifest.json "$C:$ROOT/extensions/dl-keep-sw/manifest.json"

docker rm -f dl-keep >/dev/null 2>&1 || true
docker run -d --name dl-keep --restart unless-stopped --network "container:$C" \
  -e DL_URL="http://127.0.0.1:$P" -e KEEP_WATCH=1 -e KEEP_DATA=/app/data \
  -v "$DIR":/app node:22-alpine node /app/keep-server.js >/dev/null
sleep 3

echo "── 도우미 기록"
docker logs dl-keep --tail 2
echo "── 도우미:    $(docker exec "$C" wget -qO- http://127.0.0.1:4174/ping 2>/dev/null || echo '닿지 않아요')"
echo "── 알림 파일: $(docker exec "$C" wget -qO- "http://127.0.0.1:$P/extensions/dl-keep-sw/sw.js" 2>/dev/null | head -1 || true)"
