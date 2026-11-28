// 자리 지킴이 (DL-keep) — 본체
// 화면을 끄거나 다른 앱으로 넘어가도 답변이 끊기지 않게 한다.
// 서버의 도우미(keep-server.js)가 모델의 답을 끝까지 받아 두고, 이 확장은 돌아왔을 때 받은 데서부터 이어 받는다.
// 도우미가 꺼져 있으면 아무것도 건드리지 않고 드림랜드가 평소처럼 동작한다.
// 이 파일만 설치해도 동작하고, DL-keep.js(껍데기)로 설치하면 켤 때마다 최신 본체를 받아 온다.

export const manifest = {
  id: 'dl-keep',
  name: '자리 지킴이',
  version: '0.3.0',
  author: 'romantic-lamb',
  description: '화면을 끄거나 앱을 바꿔도 답변이 끊기지 않게, 서버가 끝까지 받아 두었다가 돌아오면 이어서 보여 줘요. 서버에 도우미(keep-server.js)가 켜져 있어야 해요. /keep 으로 상태를 봐요.',
};

const PROXY = '/api/proxy';
const GONE_TYPE = 'vnd.dl-keep';
const DOWN_RE = /프록시 연결 실패|ECONNREFUSED/;
const LLM_RE = /"(messages|contents|prompt)"\s*:/;
const STREAM_RE = /"stream"\s*:\s*true/;
const TYPES = ['normal', 'regen', 'continue'];
const SW_URL = '/extensions/dl-keep-sw/sw.js';              // 완료 알림을 받아 띄우는 파일 (서버의 드림랜드 폴더에 둔다)
const MANIFEST_URL = '/extensions/dl-keep-sw/manifest.json';
const flag = {
  get: k => { try { return localStorage.getItem(k); } catch { return null; } },
  set: (k, v) => { try { if (v == null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch { /* 저장소를 못 쓰는 곳 */ } },
};
const toB64u = bytes => btoa(String.fromCharCode.apply(null, bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromB64u = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - s.length % 4) % 4)), c => c.charCodeAt(0));

const abortErr = () => new DOMException('The operation was aborted.', 'AbortError');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const rid = () => { const a = new Uint8Array(12); crypto.getRandomValues(a); return Array.from(a, b => b.toString(16).padStart(2, '0')).join(''); };
function b64(str) {
  const bytes = new TextEncoder().encode(str); let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
class Gone extends Error { }

export async function activate(api) {
  let opt = { port: 4174, direct: true };
  try { opt = { ...opt, ...((await api.store.get('opt', null)) || {}) }; } catch { /* 기본값 */ }
  const helper = () => `http://127.0.0.1:${opt.port}`;

  let off = false;            // 확장을 끄면 그냥 지나가게 한다
  let up = null;              // 도우미가 켜져 있는지 (null = 아직 모름)
  let gen = null;             // 지금 받는 답변: { chatId, type, at, jobId }
  let armed = null;           // 받아 둔 답변을 다음 요청 대신 흘려보내기: { id, until }
  let pending = [];           // 답변을 받다가 화면이 사라졌을 때를 위한 기록: [{ id, chatId, name, type, at }]
  const live = new Set();     // 지금 받고 있는 요청들
  const stats = { kept: 0, resumed: 0, direct: 0 };

  const prev = window.fetch;  // 드림랜드의 fetch (그 앞의 것까지 포함)
  const call = (req, signal) => prev(PROXY, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-dreamland': '1' }, body: JSON.stringify(req), signal });
  const helperGet = (path, signal) => call({ url: helper() + path, method: 'GET' }, signal);
  const helperPost = (path, body = '{}') => call({ url: helper() + path, method: 'POST', headers: { 'Content-Type': 'application/json' }, body }).catch(() => null);
  // 이 기기의 이름표: 완료 알림을 어느 기기로 보낼지 도우미가 알아보는 데 쓴다
  let device = flag.get('dlk-device'); if (!device) { device = rid(); flag.set('dlk-device', device); }
  const alertsOn = () => flag.get('dlk-alerts') === '1';
  const isGone = r => r.status === 404 && (r.headers.get('content-type') || '').includes(GONE_TYPE);
  const isDown = async r => { if (r.status !== 502) return false; try { return DOWN_RE.test(await r.clone().text()); } catch { return false; } };

  async function ping() {
    try { const r = await helperGet('/ping'); const j = r.ok ? await r.json() : null; up = !!(j && j.keep); }
    catch { up = false; }
    return up;
  }
  const savePending = () => api.store.set('pending', pending).catch(() => { });
  const dropPending = id => { const n = pending.length; pending = pending.filter(p => p.id !== id); if (pending.length !== n) { savePending(); drawBanner(); } };
  const ack = id => { void helperPost('/ack/' + id); };

  // ───────── 요청 하나를 끊기지 않게 받기
  /** 끊긴 자리(받은 바이트 수)부터 다시 잇는다. 도우미에 그 일이 없으면 Gone */
  async function reopen(job) {
    let wait = 400;
    for (let n = 0; n < 45; n++) {
      if (job.user) throw abortErr();
      try {
        job.ctl = new AbortController();
        const r = await helperGet(`/job/${job.id}?from=${job.received}`, job.ctl.signal);
        if (isGone(r)) throw new Gone('서버가 받아 둔 답변이 없어요 (도우미가 다시 켜졌을 수 있어요)');
        if (!(await isDown(r)) && r.body) return r;
      } catch (e) { if (e instanceof Gone) throw e; if (job.user) throw abortErr(); }
      await sleep(wait); wait = Math.min(wait * 1.5, 5000);
    }
    throw new Error('서버와 다시 이어지지 않아요. 연결을 확인해 주세요.');
  }

  async function keepFetch(input, init, bodyText, llmStream) {
    const signal = init.signal || null;
    if (signal && signal.aborted) throw abortErr();
    const replay = armed && gen && Date.now() < armed.until ? armed : null; if (replay) armed = null;
    const job = { id: replay ? replay.id : rid(), received: 0, ctl: null, user: false, resumed: 0, seen: 0, main: false, reader: null };
    const onAbort = () => { job.user = true; if (job.ctl) job.ctl.abort(); if (!replay) void helperPost('/cancel/' + job.id); };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    const end = () => { live.delete(job); if (signal) signal.removeEventListener('abort', onAbort); };
    live.add(job);

    let res;
    try {
      try {
        job.ctl = new AbortController();
        res = replay ? await helperGet(`/job/${job.id}?from=0`, job.ctl.signal)
          : await call({ url: `${helper()}/start?id=${job.id}${alertsOn() && gen && TYPES.includes(gen.type) && (!gen.jobId || llmStream) ? `&device=${device}&notify=1&title=${encodeURIComponent(gen.name || '')}` : ''}`, method: 'POST', headers: { 'Content-Type': 'application/json' }, bodyB64: b64(bodyText) }, job.ctl.signal);
      } catch (e) {
        if (job.user) throw abortErr();
        res = await reopen(job);   // 보내는 중에 끊겼다: 도우미가 받았으면 거기서 잇는다
      }
      if (!replay && await isDown(res)) { up = false; end(); return prev(input, init); }   // 도우미가 꺼져 있다: 평소대로
      if (isGone(res)) throw new Gone('서버가 받아 둔 답변이 없어요');
    } catch (e) {
      end();
      if (e instanceof Gone && !replay && !job.user) return prev(input, init);   // 도우미에 닿기 전에 끊겼다: 평소대로 다시 보낸다
      throw e;
    }
    stats.kept++;

    // 채팅 답변이면 적어 둔다 (받는 도중 화면이 사라지면 다음에 열 때 찾아 준다)
    if (gen) {
      if (replay) { gen.jobId = job.id; job.main = true; }
      else if (res.status < 400 && TYPES.includes(gen.type) && (!gen.jobId || llmStream)) {
        if (gen.jobId) dropPending(gen.jobId);
        gen.jobId = job.id; job.main = true;
        pending.push({ id: job.id, chatId: gen.chatId, name: gen.name, type: gen.type, at: gen.at }); savePending();
      }
    }
    const done = () => { end(); if (!job.main) ack(job.id); if (job.resumed) { stats.resumed++; api.toast('끊겼던 답변을 이어 받았어요', 'ok'); } };

    if (!res.body || [204, 205, 304].includes(res.status)) { done(); return res; }
    job.reader = res.body.getReader();
    const body = new ReadableStream({
      async pull(c) {
        for (;;) {
          let step = null;
          try { step = await job.reader.read(); } catch { step = null; }
          if (step && !step.done) { job.received += step.value.byteLength; c.enqueue(step.value); return; }
          if (job.user) { end(); c.error(abortErr()); return; }
          if (step) {   // 끝났다고 왔다: 정말 다 받았는지 도우미에 물어본다 (중간에 끊겨도 '끝'처럼 보일 수 있다)
            let info = null;
            try { const r = await helperGet('/info/' + job.id); info = isGone(r) ? { gone: true } : await r.json(); } catch { /* 아래에서 다시 잇는다 */ }
            if (info && (info.gone || (info.over && info.state !== 'running'))) { done(); c.close(); return; }   // 확인할 길이 없다: 받은 데까지로 끝낸다
            if (info && info.state !== 'running' && info.bytes === job.received) {
              if (info.state === 'done') { done(); c.close(); }
              else { end(); if (!job.main) ack(job.id); c.error(info.state === 'cancelled' ? abortErr() : new Error('모델 쪽 연결이 중간에 끊겼어요' + (info.err ? ` (${info.err})` : ''))); }
              return;
            }
          }
          try { const r = await reopen(job); job.reader = r.body.getReader(); job.resumed++; }
          catch (e) { end(); c.error(job.user ? abortErr() : e); return; }
        }
      },
      cancel() { onAbort(); end(); },
    });
    return new Response(body, { status: res.status, statusText: res.statusText, headers: { 'Content-Type': res.headers.get('content-type') || 'application/octet-stream' } });
  }

  // ───────── 드림랜드의 요청 가로채기: 서버를 거쳐 모델로 가는 것만
  const mine = (input, init) => {
    try {
      if (!off && up && input === PROXY && init && String(init.method || '').toUpperCase() === 'POST' && typeof init.body === 'string') {
        const head = init.body.slice(0, 400);
        if (!head.includes('"bodyB64"') && !head.includes(helper())) {
          const req = JSON.parse(init.body);
          if (req && typeof req.url === 'string' && req.bodyB64 == null && !req.url.startsWith(helper()) && String(req.method || 'POST').toUpperCase() === 'POST') {
            const text = typeof req.body === 'string' ? req.body : JSON.stringify(req.body || '');
            if (LLM_RE.test(text)) return keepFetch(input, init, init.body, STREAM_RE.test(text) || /streamGenerateContent|alt=sse/.test(req.url));
          }
        }
      }
      // 브라우저가 모델에 바로 보내는 요청 (Vertex · 서버를 거치지 않는 연결): 서버를 거쳐 보내게 바꿔서 지킨다
      if (!off && up && opt.direct !== false && typeof input === 'string' && /^https?:\/\//i.test(input) && init && String(init.method || '').toUpperCase() === 'POST' && typeof init.body === 'string'
        && new URL(input).origin !== location.origin && LLM_RE.test(init.body)) {
        const hs = init.headers instanceof Headers ? Object.fromEntries(init.headers.entries()) : { ...(init.headers || {}) };
        stats.direct++;
        return keepFetch(input, init, JSON.stringify({ url: input, method: 'POST', headers: hs, body: init.body }), STREAM_RE.test(init.body) || /streamGenerateContent|alt=sse/.test(input));
      }
    } catch (e) { console.warn('[자리 지킴이]', e); }
    return prev(input, init);
  };
  window.fetch = mine;

  // ───────── 화면이 돌아왔을 때: 멈춰 있는 연결은 끊고 다시 잇는다
  let hiddenAt = 0;
  const onVis = () => {
    if (document.hidden) {
      hiddenAt = Date.now();
      // 화면을 떠난다고 도우미에 알린다 (그 사이 답변이 끝나면 알림을 보내게). 화면이 멈추기 직전이라 keepalive 로 보낸다
      if (alertsOn() && up) { try { void prev(PROXY, { method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json', 'x-dreamland': '1' }, body: JSON.stringify({ url: `${helper()}/away/${device}`, method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }) }).catch(() => { }); } catch { /* 못 보내도 연결이 끊기면 도우미가 알아챈다 */ } }
      return;
    }
    if (alertsOn() && up) void helperPost('/back/' + device);
    const away = hiddenAt ? Date.now() - hiddenAt : 0; hiddenAt = 0;
    if (up === false) void ping().then(ok => { if (ok) void checkPending(); });
    if (away < 4000 || !live.size) return;
    for (const j of live) j.seen = j.received;
    setTimeout(() => { for (const j of live) if (j.received === j.seen && !j.user && j.ctl) j.ctl.abort(); }, 1500);   // 돌아온 뒤에도 글이 안 오는 연결만
  };
  document.addEventListener('visibilitychange', onVis);

  // ───────── 받는 도중 화면이 사라졌던 답변 되찾기
  api.on('generate:start', ({ chat, type }) => { gen = { chatId: chat.id, name: (api.chat.roomName && api.chat.roomName(chat)) || chat.name || '', type, at: Date.now(), jobId: null }; });
  api.on('generate:end', ({ chat }) => {
    if (gen && gen.chatId === chat.id) { if (gen.jobId) { dropPending(gen.jobId); ack(gen.jobId); } gen = null; }
  });
  api.on('chat:open', () => drawBanner());

  api.style(`
.dlk-banner { position: fixed; left: 50%; bottom: calc(88px + env(safe-area-inset-bottom, 0px)); transform: translateX(-50%); z-index: 900; width: max-content; max-width: min(520px, 92vw);
  display: flex; flex-direction: column; gap: 8px; padding: 12px 14px; border-radius: 14px; background: var(--panel, var(--bg, #fff)); color: var(--text, #222); border: 1px solid var(--line, rgba(0,0,0,.15)); box-shadow: var(--shadow, 0 6px 24px rgba(0,0,0,.18)); font-size: .92em; }
.dlk-banner b { font-weight: 700; } .dlk-banner small { opacity: .7; }
.dlk-row { display: flex; gap: 8px; justify-content: flex-end; flex-wrap: wrap; }
.dlk-row button { border: 1px solid var(--line, rgba(0,0,0,.2)); border-radius: 999px; padding: 6px 14px; background: none; color: inherit; font: inherit; cursor: pointer; }
.dlk-row button.dlk-main { background: var(--text, #222); color: var(--bg, #fff); border-color: transparent; }
.dlk-banner.dlk-alerts { bottom: calc(200px + env(safe-area-inset-bottom, 0px)); }`);

  // ───────── 완료 알림 (이 기기에서 켜야 온다. 아이폰은 홈 화면에 추가한 드림랜드에서만)
  const canAlert = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  const isIos = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const standalone = () => navigator.standalone === true || (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches);
  async function swReady() {
    const reg = await navigator.serviceWorker.register(SW_URL);
    if (reg.active) return reg;
    const w = reg.installing || reg.waiting;
    if (w) await new Promise((ok, no) => {
      const t = setTimeout(() => no(new Error('알림 파일이 준비되지 않았어요. 잠시 뒤 다시 눌러 주세요.')), 10000);
      w.addEventListener('statechange', () => { if (w.state === 'activated') { clearTimeout(t); ok(); } else if (w.state === 'redundant') { clearTimeout(t); no(new Error('알림 파일을 설치하지 못했어요.')); } });
    });
    return reg;
  }
  /** 이 기기의 알림 주소를 도우미에 알려 둔다 (도우미의 서명 키가 바뀌었으면 새로 받는다) */
  async function syncAlerts(reg) {
    const r = await helperGet('/vapid'); const key = r.ok ? (await r.json()).key : '';
    if (!key) throw new Error('서버의 도우미가 알림을 지원하지 않아요. 도우미를 새 버전으로 바꿔 주세요.');
    let sub = await reg.pushManager.getSubscription();
    if (sub) { const cur = sub.options && sub.options.applicationServerKey ? toB64u(new Uint8Array(sub.options.applicationServerKey)) : ''; if (cur && cur !== key) { await sub.unsubscribe(); sub = null; } }
    if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: fromB64u(key) });
    const res = await helperPost('/sub/' + device, JSON.stringify(sub.toJSON()));
    if (!res || !res.ok) throw new Error('도우미에 이 기기를 등록하지 못했어요.');
  }
  async function enableAlerts() {
    const perm = await Notification.requestPermission();   // 누른 직후에 바로 물어야 한다 (아이폰은 누른 순간에만 물을 수 있다)
    if (perm !== 'granted') return api.toast('알림이 허용되지 않았어요. 기기 설정에서 드림랜드의 알림을 켠 뒤 다시 눌러 주세요.', 'err');
    try {
      const chk = await prev(SW_URL, { cache: 'no-store' }).catch(() => null);
      if (!chk || !chk.ok) throw new Error('서버에 알림 파일(sw.js)이 없어요. 설치 안내의 서버 명령을 다시 실행해 주세요.');
      await syncAlerts(await swReady());
      flag.set('dlk-alerts', '1'); drawAlertCard(true);
      api.toast('완료 알림을 켰어요. 시험 알림으로 확인해 보세요.', 'ok');
    } catch (e) { console.error('[자리 지킴이]', e); api.toast('알림을 켜지 못했어요: ' + (e && e.message || e), 'err'); }
  }
  async function disableAlerts() {
    flag.set('dlk-alerts', null);
    try { const reg = await navigator.serviceWorker.getRegistration(SW_URL); const sub = reg && await reg.pushManager.getSubscription(); if (sub) await sub.unsubscribe(); } catch { /* 이미 없다 */ }
    void helperPost('/unsub/' + device);
    api.toast('이 기기의 완료 알림을 껐어요.', 'ok');
  }
  async function testAlert() {
    const r = await helperPost('/testalert/' + device); let j = null; try { j = r && await r.json(); } catch { /* 아래에서 알린다 */ }
    if (j && j.ok) api.toast('시험 알림을 보냈어요. 화면을 끄거나 다른 앱으로 가서 기다려 보세요.', 'ok');
    else api.toast('시험 알림을 보내지 못했어요' + (j ? ` (${j.status || ''} ${j.why || ''})`.replace(/\(\s*\)/, '') : '. 도우미에 닿지 않아요.'), 'err');
  }
  let alertCard = null;
  function drawAlertCard(show) {
    if (alertCard) { alertCard.remove(); alertCard = null; }
    if (!show) return;
    alertCard = el('div', 'dlk-banner dlk-alerts'); alertCard.setAttribute('role', 'dialog');
    const msg = el('div'), row = el('div', 'dlk-row');
    const add = (label, fn, main) => { const b = el('button', main ? 'dlk-main' : '', label); b.type = 'button'; b.onclick = fn; row.append(b); };
    const close = () => { flag.set('dlk-alerts-asked', '1'); drawAlertCard(false); };
    if (!canAlert()) {
      msg.append(el('b', '', '이 화면에서는 알림을 받을 수 없어요'), el('br'), el('small', '', isIos && !standalone() ? '아이폰은 사파리 공유 버튼 › "홈 화면에 추가"로 만든 드림랜드에서만 알림을 받을 수 있어요. 그렇게 연 드림랜드에서 /keep alert 를 다시 쳐 주세요.' : '이 브라우저가 알림을 지원하지 않아요.'));
      add('닫기', close);
    } else if (alertsOn()) {
      msg.append(el('b', '', '완료 알림이 켜져 있어요'), el('br'), el('small', '', '화면을 안 보는 사이 답변이 끝나면 이 기기로 알려 드려요.'));
      add('끄기', () => { void disableAlerts(); drawAlertCard(false); }); add('닫기', close); add('시험 알림 보내기', () => void testAlert(), true);
    } else {
      msg.append(el('b', '', '답변이 끝나면 알림을 받을까요?'), el('br'), el('small', '', '화면을 끄거나 다른 앱에 있을 때 답변이 끝나면 이 기기로 알려 드려요.'));
      add('나중에', close); add('알림 켜기', () => void enableAlerts(), true);
    }
    alertCard.append(msg, row); document.body.append(alertCard);
  }
  // 홈 화면에 추가할 때 앱으로 인정받게 (아이폰 알림에 필요할 수 있다). 드림랜드에 이미 있으면 건드리지 않는다
  async function addManifest() {
    try {
      if (document.querySelector('link[rel="manifest"]')) return;
      const r = await prev(MANIFEST_URL, { cache: 'no-store' }); if (!r.ok) return;
      const l = document.createElement('link'); l.rel = 'manifest'; l.href = MANIFEST_URL; l.dataset.ext = 'dl-keep'; document.head.append(l);
    } catch { /* 없으면 그만 */ }
  }
  async function startAlerts() {
    void addManifest();
    if (!canAlert()) return;
    if (alertsOn()) { if (Notification.permission === 'granted') { try { await syncAlerts(await swReady()); } catch (e) { console.warn('[자리 지킴이] 알림 등록을 새로 하지 못했어요', e); } } else flag.set('dlk-alerts', null); }
    else if (!flag.get('dlk-alerts-asked') && Notification.permission !== 'denied') {
      try { const r = await helperGet('/vapid'); if (r.ok && (await r.json()).key) drawAlertCard(true); } catch { /* 도우미가 옛 버전 */ }
    }
  }

  let banner = null;
  const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };
  function drawBanner() {
    if (banner) { banner.remove(); banner = null; }
    const p = pending.find(x => x.found && (!gen || gen.jobId !== x.id)); if (!p) return;
    const here = (api.chat.current().chat || {}).id === p.chatId;
    banner = el('div', 'dlk-banner'); banner.setAttribute('role', 'status');
    const msg = el('div'); msg.append(el('b', '', '화면이 꺼진 사이 받아 둔 답변이 있어요'), el('br'), el('small', '', here ? '이 채팅에 이어서 넣을 수 있어요.' : `채팅 "${p.name || '이름 없음'}"을 열면 넣을 수 있어요.`));
    const row = el('div', 'dlk-row');
    const no = el('button', '', '버리기'); no.type = 'button'; no.onclick = () => { ack(p.id); dropPending(p.id); };
    row.append(no);
    if (here) { const yes = el('button', 'dlk-main', '채팅에 받기'); yes.type = 'button'; yes.onclick = () => void restore(p); row.append(yes); }
    banner.append(msg, row); document.body.append(banner);
  }
  async function restore(p) {
    const { chat, msgs, busy } = api.chat.current();
    if (!chat || chat.id !== p.chatId) return;
    if (busy) return api.toast('지금 답변을 받는 중이에요. 끝난 뒤에 다시 눌러 주세요.', 'err');
    const last = msgs[msgs.length - 1];
    let type = null;
    if (p.type === 'normal') type = last && last.role === 'user' ? 'normal' : last && last.role === 'assistant' && last.ts >= p.at - 3000 ? 'regen' : null;
    else if (last && last.role === 'assistant') type = p.type;
    if (!type) return api.toast('채팅이 그때와 달라져서 넣을 수 없어요. 필요 없으면 버려 주세요.', 'err');
    if (banner) { banner.remove(); banner = null; }
    armed = { id: p.id, until: Date.now() + 20000 };
    try { await api.chat.generate(type); }
    finally { if (armed && armed.id === p.id) { armed = null; drawBanner(); } }   // 요청까지 가지 못했다: 다시 누를 수 있게
  }
  async function checkPending() {
    if (!pending.length) return;
    for (const p of [...pending]) {
      if (gen && gen.jobId === p.id) continue;
      try { const r = await helperGet('/info/' + p.id); if (isGone(r)) dropPending(p.id); else if (r.ok) p.found = true; }
      catch { /* 다음에 다시 */ }
    }
    drawBanner();
  }

  api.command('keep', {
    help: '자리 지킴이 상태를 봐요. 완료 알림 켜기/끄기/시험: /keep alert · 도우미 포트: /keep port 4174 · 브라우저가 모델에 바로 보내는 요청도 지키기: /keep direct on|off',
    run: async arg => {
      const a = String(arg || '').trim(), m = a.match(/^port\s+(\d{2,5})$/i), d = a.match(/^direct\s+(on|off)$/i);
      if (/^(alert|alerts|알림)$/i.test(a)) { if (up === false) await ping(); return drawAlertCard(true); }
      if (m) { opt.port = +m[1]; await api.store.set('opt', opt); }
      if (d) { opt.direct = d[1].toLowerCase() === 'on'; await api.store.set('opt', opt); }
      const ok = await ping();
      api.toast(ok ? `자리 지킴이: 도우미 연결됨 (포트 ${opt.port}) · 이번에 지킨 요청 ${stats.kept}개 (바로 보내던 것 ${stats.direct}개) · 이어 받은 답변 ${stats.resumed}개 · 받는 중 ${live.size}개 · 완료 알림 ${alertsOn() ? '켜짐' : '꺼짐 (/keep alert)'}` : `자리 지킴이: 도우미에 닿지 않아요 (포트 ${opt.port}). 서버에서 keep-server.js 가 켜져 있는지 확인해 주세요. 지금은 평소처럼 동작해요.`, ok ? 'ok' : 'err');
      if (ok) void checkPending();
    },
  });

  try { pending = ((await api.store.get('pending', [])) || []).filter(p => p && p.id && Date.now() - p.at < 6 * 3600000); } catch { pending = []; }
  void ping().then(ok => { if (ok) { void checkPending(); void startAlerts(); } else console.warn('[자리 지킴이] 도우미에 닿지 않아요. 평소처럼 동작해요.'); });
  const timer = setInterval(() => { if (up === false && !document.hidden) void ping().then(ok => { if (ok) void checkPending(); }); }, 60000);

  return () => {
    off = true; clearInterval(timer);
    document.removeEventListener('visibilitychange', onVis);
    if (window.fetch === mine) window.fetch = prev;
    if (banner) banner.remove();
    if (alertCard) alertCard.remove();
    const l = document.querySelector('link[rel="manifest"][data-ext="dl-keep"]'); if (l) l.remove();
  };
}
