#!/bin/sh
# 자리 지킴이 (DL-keep) — 안드로이드 Termux 에서 도는 드림랜드에 설치하거나 새 버전으로 바꾼다.
#   sh install-termux.sh              # 드림랜드 폴더가 ~/dreamland 일 때
#   sh install-termux.sh ~/다른폴더
# 하는 일: ① 최신 파일을 ~/dl-keep 에 받는다 ② 알림 파일(sw.js)을 드림랜드 폴더에 넣는다
#          ③ 도우미와 드림랜드를 한 번에 켜는 ~/dl-keep/start.sh 를 만든다
set -e
DL=${1:-$HOME/dreamland}
DIR=$HOME/dl-keep
RAW=https://raw.githubusercontent.com/romantic-lamb/DL-keep/main

if [ ! -f "$DL/server.js" ]; then
  echo "드림랜드 폴더를 찾지 못했어요: $DL"
  echo "드림랜드를 다른 폴더에 받았다면 그 폴더를 적어 주세요. 예: sh install-termux.sh ~/DreamLand"
  exit 1
fi
DL=$(cd "$DL" && pwd)

mkdir -p "$DIR" "$DL/extensions/dl-keep-sw" && cd "$DIR"
for f in keep-server.js sw.js manifest.json; do curl -fsSL -o "$f" "$RAW/$f?$(date +%s)"; done
cp sw.js manifest.json "$DL/extensions/dl-keep-sw/"

cat > "$DIR/start.sh" <<EOF
#!/bin/sh
# 도우미를 뒤에서 켠 다음 드림랜드를 켠다. 드림랜드를 끄면(Ctrl+C) 도우미도 같이 끈다.
command -v termux-wake-lock >/dev/null 2>&1 && termux-wake-lock
[ -f "$DIR/keep.pid" ] && kill "\$(cat "$DIR/keep.pid")" 2>/dev/null
node "$DIR/keep-server.js" > "$DIR/keep.log" 2>&1 &
echo \$! > "$DIR/keep.pid"
trap 'kill "\$(cat "$DIR/keep.pid")" 2>/dev/null' EXIT INT TERM
cd "$DL" && sh start.sh "\$@"
EOF

echo "설치했어요."
echo "  드림랜드 폴더: $DL"
echo "  앞으로 드림랜드는 이렇게 켜 주세요:  sh ~/dl-keep/start.sh"
