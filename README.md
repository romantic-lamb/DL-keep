# 자리 지킴이 (DL-keep)

드림랜드(DreamLand)에서 답변을 받는 도중에 **화면을 끄거나 다른 앱으로 넘어가도 생성이 끊기지 않게** 하는 확장입니다.

드림랜드 서버는 브라우저 연결이 끊기면 모델 요청도 같이 취소합니다. 그래서 휴대폰 화면이 꺼지면 답변이 중간에 잘립니다.
자리 지킴이는 서버에 작은 도우미를 하나 더 띄워, 모델의 답을 끝까지 받아 두게 합니다.

- **잠깐 다녀왔을 때**: 끊긴 자리부터 이어 받아, 아무 일 없었던 것처럼 답변이 마저 써집니다.
- **화면이 아예 다시 열렸을 때**(브라우저가 페이지를 버린 경우): "받아 둔 답변이 있어요" 카드가 뜨고, `채팅에 받기`를 누르면 그 답변이 채팅에 들어옵니다. 모델을 다시 부르지 않습니다.
- **멈춤 버튼**을 누르면 서버 쪽 요청도 취소됩니다.
- 도우미가 꺼져 있으면 아무것도 건드리지 않고 드림랜드가 평소처럼 동작합니다.

구성은 두 가지입니다.

| 파일 | 어디에 | 하는 일 |
| --- | --- | --- |
| `keep-server.js` | 드림랜드 서버(Vultr) | 모델의 답을 끝까지 받아 둔다 |
| `DL-keep.js` + `core.js` | 드림랜드 확장 | 돌아왔을 때 이어 받는다 |

> **안드로이드 폰에서 Termux로 드림랜드를 돌린다면** 이 문서 대신 [안드로이드 안내(ANDROID.md)](ANDROID.md)를 보세요.

## 1. 서버에 도우미 켜기

드림랜드를 어떻게 돌리는지에 따라 둘 중 하나를 고릅니다. 도우미는 드림랜드와 **같은 127.0.0.1**을 써야 합니다.

### 드림랜드가 도커 컨테이너일 때

도우미도 컨테이너로 띄우고, 드림랜드 컨테이너의 네트워크를 같이 쓰게 합니다. 아래는 드림랜드 컨테이너 이름이 `dreamland`일 때입니다.

```bash
mkdir -p ~/dl-keep && cd ~/dl-keep
curl -fsSL -o install-docker.sh "https://raw.githubusercontent.com/romantic-lamb/DL-keep/main/install-docker.sh?$(date +%s)"
sh install-docker.sh
```

(컨테이너 이름이 다르면 `sh install-docker.sh 이름`.) 이 파일은 최신 도우미를 받고, 알림 파일(`sw.js`)을 드림랜드 폴더의 `extensions/dl-keep-sw/`에 넣고, 도우미 컨테이너 `dl-keep`을 새로 켭니다. 끝에 아래처럼 보이면 됩니다.

```
── 도우미:    {"ok":true,"keep":"0.2.0","jobs":0,"alerts":true}
── 알림 파일: // 자리 지킴이 (DL-keep) — 완료 알림을 받아 띄우는 파일 (service worker)
```

- 드림랜드 컨테이너를 **다시 켜면**(restart) 도우미는 1~2분 안에 스스로 다시 붙습니다.
- 드림랜드 컨테이너를 **새로 만들면**(업데이트하며 지우고 다시 만들기, `docker compose up` 으로 다시 만들기) `sh ~/dl-keep/install-docker.sh` 를 한 번 더 실행해야 합니다.
- 도우미를 새 버전으로 바꿀 때도 위 세 줄을 그대로 다시 실행합니다. 알림을 켠 기기 목록은 `~/dl-keep/data`에 남아 있어 그대로 이어집니다.
- 기록 보기: `docker logs dl-keep --tail 30`

### 드림랜드를 서버에 직접 깔아 돌릴 때 (node 가 서버에 있을 때)

```bash
mkdir -p ~/dl-keep && cd ~/dl-keep
curl -fsSL -o keep-server.js https://raw.githubusercontent.com/romantic-lamb/DL-keep/main/keep-server.js
node keep-server.js
```

`자리 지킴이 도우미 … — 127.0.0.1:4174 → http://127.0.0.1:4173` 이 보이면 `Ctrl+C`로 끄고, 서버가 재부팅돼도 계속 켜져 있게 등록합니다.

```bash
sudo tee /etc/systemd/system/dl-keep.service >/dev/null <<UNIT
[Unit]
Description=DL-keep (Dreamland helper)
After=network.target

[Service]
ExecStart=$(command -v node) $HOME/dl-keep/keep-server.js
Restart=always
User=$USER
Environment=DL_URL=http://127.0.0.1:4173

[Install]
WantedBy=multi-user.target
UNIT
sudo systemctl daemon-reload && sudo systemctl enable --now dl-keep
systemctl status dl-keep --no-pager | head -5
```

- 드림랜드를 4173이 아닌 포트로 돌리고 있으면 `DL_URL`의 숫자를 그 포트로 바꿉니다.
- 새 버전으로 바꿀 때: `curl` 줄을 다시 실행하고 `sudo systemctl restart dl-keep`.
- 완료 알림을 쓰려면 저장소의 `sw.js` · `manifest.json` 을 드림랜드 폴더의 `extensions/dl-keep-sw/` 에 넣습니다.
- 기록 보기: `journalctl -u dl-keep -n 30 --no-pager`

어느 쪽이든 도우미는 서버 안(127.0.0.1)에서만 듣습니다. 방화벽이나 nginx/Caddy 설정은 건드릴 필요가 없습니다.

## 2. 드림랜드에 확장 설치

드림랜드 › 확장 › **URL로 설치**에 아래 주소를 넣습니다.

```
https://github.com/romantic-lamb/DL-keep/blob/main/DL-keep.js
```

설치한 뒤 채팅 입력창에 `/keep` 을 치면 도우미와 이어졌는지 알려 줍니다.

## 꼭 확인할 것

- **모델 요청이 드림랜드 서버를 거쳐 나갑니다.** 원래 브라우저가 모델에 바로 보내던 연결(Vertex 등)도, 이 확장을 켜 두면 서버를 거쳐 보냅니다. 그래야 서버가 대신 받아 둘 수 있습니다. 끄려면 `/keep direct off`.
- 화면을 끈 채로 두면 답변은 서버에 쌓여 있다가, **드림랜드를 다시 열었을 때** 들어옵니다. 화면이 꺼진 동안에는 번역 · 삽화 같은 뒤처리도 멈춰 있다가 돌아오면 이어집니다.
- 받아 둔 답변은 서버 메모리에만 있고, 건네주면 지웁니다. 찾아가지 않으면 3시간 뒤에 지웁니다. 도우미나 드림랜드 서버를 다시 켜면 받던 것은 사라집니다.
- 탭을 닫아 버려도 서버는 그 답변을 끝까지 받습니다(토큰이 쓰입니다). 그만두려면 닫기 전에 멈춤 버튼을 누르세요.

## 알림

화면을 안 보는 사이 답변이 끝나면 그 기기로 **완료 알림**을 보냅니다. 화면이 꺼져 있거나 드림랜드가 닫혀 있어도 옵니다. 보고 있을 때는 보내지 않습니다.

- 켜기: 알림을 받을 기기에서 드림랜드를 열고 입력창에 `/keep alert` → **알림 켜기**. 같은 카드에서 **시험 알림 보내기**와 **끄기**를 할 수 있습니다. 기기마다 따로 켭니다.
- **아이폰**은 사파리 탭에서는 안 되고, 공유 버튼 › **홈 화면에 추가**로 만든 드림랜드에서만 됩니다 (iOS 16.4 이상).
- 알림에는 채팅 이름과 "답변이 도착했어요"만 담깁니다. 답변 내용은 담지 않습니다.
- 알림은 애플 · 구글 같은 브라우저 회사의 알림 서버를 거쳐 가고, 내용은 받는 기기만 풀 수 있게 잠겨서 갑니다.
- 안 올 때: 서버에서 `docker logs dl-keep --tail 20` 을 보면 `알림 → 서버이름 응답코드` 줄이 남습니다 (201 이면 알림 서버가 받은 것).
- PC에서 탭만 가려 둔 정도라면 드림랜드에 원래 있는 기능으로도 충분합니다. 설정 › 소리와 알림의 "답변이 오면 소리 내기", 설정 › 채팅의 "화면을 안 보고 있을 때 온 연락을 알림으로 받기".

## 설정

| 환경 변수 (도우미) | 기본값 | 뜻 |
| --- | --- | --- |
| `KEEP_PORT` | 4174 | 도우미 포트. 바꾸면 드림랜드에서 `/keep port 번호` 도 맞춥니다 |
| `DL_URL` | http://127.0.0.1:4173 | 드림랜드 서버 주소 |
| `KEEP_TTL_MIN` | 180 | 끝난 답변을 들고 있는 시간(분) |
