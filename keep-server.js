#!/usr/bin/env node
// 자리 지킴이 (DL-keep) — 도우미 서버
//
// 드림랜드 서버 옆에서 도는 작은 프로그램. 드림랜드는 브라우저 연결이 끊기면 모델 요청도 같이 취소하는데,
// 이 도우미가 사이에 서서 요청을 끝까지 받아 두고, 브라우저가 돌아오면 받은 데까지 이어서 건네준다.
//
//   브라우저 → 드림랜드 /api/proxy → 도우미(이 파일) → 드림랜드 /api/proxy → 모델
//
// · 127.0.0.1 에서만 듣는다. 바깥에서는 드림랜드를 거쳐야만 닿는다.
// · API 키는 여기서 다루지 않는다. 키 꼬리표는 드림랜드 서버가 평소처럼 끼워 넣는다.
// · 받아 둔 답변은 메모리에만 있다가 건네주면 지운다 (안 찾아가면 KEEP_TTL_MIN 분 뒤에 지운다).
//
// 실행:  node keep-server.js
// 설정:  KEEP_PORT(기본 4174) · DL_URL(기본 http://127.0.0.1:4173) · KEEP_TTL_MIN(기본 180)
//        KEEP_WATCH=1 — 드림랜드에 계속 닿지 않으면 스스로 꺼진다 (도커에서 드림랜드 컨테이너가 다시 켜졌을 때 따라서 다시 켜지게)
'use strict';
const http = require('http');

const VERSION = '0.1.1';
const PORT = Number(process.env.KEEP_PORT) || 4174;
const DL_URL = String(process.env.DL_URL || 'http://127.0.0.1:4173').replace(/\/+$/, '');
const TTL = (Number(process.env.KEEP_TTL_MIN) || 180) * 60000;   // 끝난 일을 들고 있는 시간
const RUN_MAX = 60 * 60000;            // 한 요청이 이보다 오래 걸리면 그만둔다
const JOB_MAX = 48 * 1024 * 1024;      // 한 요청에서 받아 두는 최대 크기 (넘으면 이어받기 없이 흘려보내기만 한다)
const JOBS_MAX = 80;
const BODY_MAX = 64 * 1024 * 1024;
const GONE_TYPE = 'application/vnd.dl-keep+json';

/** id → { id, at, end, state: running|done|error|cancelled, status, type, chunks[], bytes, over, ac, subs:Set, head:Promise, err } */
const jobs = new Map();
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

function send(res, status, obj, type = 'application/json') {
  const buf = Buffer.from(typeof obj === 'string' ? obj : JSON.stringify(obj));
  res.writeHead(status, { 'Content-Type': type, 'Content-Length': buf.length, 'Cache-Control': 'no-store' });
  res.end(buf);
}
const gone = res => send(res, 404, { error: 'keep: no such job', gone: true }, GONE_TYPE);

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []; let n = 0;
    req.on('data', c => { n += c.length; if (n > BODY_MAX) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
    req.on('aborted', () => reject(new Error('aborted')));
  });
}

function start(id, raw) {
  const job = { id, at: Date.now(), end: 0, state: 'running', status: 0, type: '', chunks: [], bytes: 0, over: false, ac: new AbortController(), subs: new Set(), err: '' };
  let headReady; job.head = new Promise(r => { headReady = r; });
  jobs.set(id, job);
  const push = buf => {
    job.bytes += buf.length;
    if (!job.over) { if (job.bytes > JOB_MAX) { job.over = true; job.chunks = []; } else job.chunks.push(buf); }
    for (const fn of job.subs) fn(buf);
  };
  (async () => {
    try {
      const up = await fetch(DL_URL + '/api/proxy', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-dreamland': '1' }, body: raw, signal: job.ac.signal });
      job.status = up.status; job.type = up.headers.get('content-type') || 'application/octet-stream'; headReady();
      if (up.body) for await (const c of up.body) push(Buffer.from(c));
      job.state = 'done';
    } catch (e) {
      const msg = (e && e.cause && e.cause.message) || (e && e.message) || String(e);
      job.state = job.ac.signal.aborted ? 'cancelled' : 'error'; job.err = msg;
      if (!job.status) { job.status = 502; job.type = 'application/json'; push(Buffer.from(JSON.stringify({ error: 'keep: ' + (job.state === 'cancelled' ? 'cancelled' : '드림랜드 서버에 닿지 못했어요 — ' + msg) }))); }
      headReady();
    } finally {
      job.end = Date.now();
      for (const fn of job.subs) fn(null);
      log(`#${id.slice(0, 6)} ${job.state} ${job.status} ${job.bytes}B ${((job.end - job.at) / 1000).toFixed(1)}s${job.err ? ' — ' + job.err : ''}`);
    }
  })();
  return job;
}

/** from 번째 바이트부터 건넨다. 아직 받는 중이면 끝날 때까지 이어서 흘려보낸다. 듣던 쪽이 끊겨도 받기는 계속한다 */
async function serve(job, from, req, res) {
  let closed = false; res.on('close', () => { closed = true; });
  await job.head; if (closed) return;
  if (job.over && from < job.bytes) return gone(res);   // 너무 커서 들고 있지 않다
  res.writeHead(job.status, { 'Content-Type': job.type, 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
  let pos = 0;
  for (const c of job.chunks) {   // 여기부터 끝까지는 한 번에 돈다 (사이에 새 조각이 끼어들지 않는다)
    const next = pos + c.length;
    if (next > from) res.write(pos >= from ? c : c.subarray(from - pos));
    pos = next;
  }
  if (job.state !== 'running') return res.end();
  const fn = buf => { if (buf === null) { job.subs.delete(fn); res.end(); } else res.write(buf); };
  job.subs.add(fn);
  res.on('close', () => job.subs.delete(fn));
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    const [, cmd, id = ''] = url.pathname.split('/');
    if (cmd === 'ping') return send(res, 200, { ok: true, keep: VERSION, jobs: jobs.size });
    if (cmd === 'start' && req.method === 'POST') {
      const jid = url.searchParams.get('id') || '';
      if (!/^[\w-]{8,64}$/.test(jid)) return send(res, 400, { error: 'keep: bad id' });
      const raw = await readBody(req);   // 다 받은 뒤에야 일을 만든다 (올리다 끊긴 요청은 없던 일이 된다)
      let inner; try { inner = JSON.parse(raw.toString('utf8')); } catch { return send(res, 400, { error: 'keep: bad body' }); }
      if (!inner || typeof inner.url !== 'string') return send(res, 400, { error: 'keep: bad body' });
      let host = ''; try { const u = new URL(inner.url.replace(/@@dl:[\w-]+:\w+@@/g, 'x')); host = u.hostname + ':' + (u.port || ''); } catch { /* 드림랜드가 걸러 준다 */ }
      if (/^(127\.0\.0\.1|localhost|\[::1\]):/.test(host) && host.endsWith(':' + PORT)) return send(res, 400, { error: 'keep: loop' });
      if (jobs.has(jid)) return serve(jobs.get(jid), 0, req, res);
      if (jobs.size >= JOBS_MAX) sweep(true);
      return serve(start(jid, raw), 0, req, res);
    }
    const job = jobs.get(id);
    if (cmd === 'job') { if (!job) return gone(res); return serve(job, Math.max(0, Number(url.searchParams.get('from')) || 0), req, res); }
    if (cmd === 'info') { if (!job) return gone(res); return send(res, 200, { ok: true, state: job.state, bytes: job.bytes, status: job.status, at: job.at, end: job.end, over: job.over, err: job.err }); }
    if (cmd === 'cancel') { if (job && job.state === 'running') job.ac.abort(); return send(res, 200, { ok: true }); }
    if (cmd === 'ack') { if (job) { if (job.state === 'running') job.ac.abort(); jobs.delete(id); } return send(res, 200, { ok: true }); }
    send(res, 404, { error: 'keep: unknown' });
  } catch (e) {
    if (!res.headersSent) send(res, 500, { error: 'keep: ' + (e.message || e) }); else res.end();
  }
});

function sweep(hard) {
  const t = Date.now();
  for (const [id, j] of jobs) {
    if (j.state === 'running') { if (t - j.at > RUN_MAX) j.ac.abort(); }
    else if (t - j.end > TTL) jobs.delete(id);
  }
  if (hard && jobs.size >= JOBS_MAX) {   // 그래도 꽉 찼으면 끝난 것 가운데 오래된 것부터
    const done = [...jobs.values()].filter(j => j.state !== 'running').sort((a, b) => a.end - b.end);
    for (const j of done.slice(0, Math.ceil(JOBS_MAX / 4))) jobs.delete(j.id);
  }
}
setInterval(sweep, 60000).unref();

// 도커에서 드림랜드 컨테이너의 네트워크를 빌려 쓸 때: 드림랜드가 다시 켜지면 빌린 네트워크가 사라진다.
// 닿지 않는 채로 90초가 지나면 꺼져서, 도커가 다시 켜 주며 새 네트워크에 붙게 한다
if (process.env.KEEP_WATCH === '1') {
  let miss = 0;
  setInterval(async () => {
    try { const r = await fetch(DL_URL + '/api/ping', { signal: AbortSignal.timeout(5000) }); miss = r.ok ? 0 : miss + 1; } catch { miss++; }
    if (miss >= 3) { log('드림랜드에 닿지 않아 다시 시작해요'); process.exit(1); }
  }, 30000).unref();
}

server.on('error', e => {
  if (e.code === 'EADDRINUSE') console.error(`${PORT}번 포트를 이미 쓰고 있어요. 도우미가 이미 켜져 있거나, KEEP_PORT 로 다른 번호를 정해 주세요.`);
  else console.error(e);
  process.exit(1);
});
server.listen(PORT, '127.0.0.1', () => log(`자리 지킴이 도우미 ${VERSION} — 127.0.0.1:${PORT} → ${DL_URL}`));
