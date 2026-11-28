// 자리 지킴이 (DL-keep) — 껍데기
// 드림랜드에는 이 파일을 설치한다. 켤 때마다 GitHub에서 최신 본체(core.js)를 받아 와 실행하고,
// 받지 못하면 지난번에 받아 둔 본체로 돌아간다.

export const manifest = {
  id: 'dl-keep',
  name: '자리 지킴이',
  version: 'auto',
  author: 'romantic-lamb',
  description: '화면을 끄거나 앱을 바꿔도 답변이 끊기지 않게, 서버가 끝까지 받아 두었다가 돌아오면 이어서 보여 줘요. 켤 때마다 GitHub에서 최신 버전을 받아 와요.',
};

const CORE_URL = 'https://raw.githubusercontent.com/romantic-lamb/DL-keep/main/core.js';
const TIMEOUT = 6000;

const versionOf = (code) => (code.match(/version:\s*['"]([^'"]+)['"]/) || [])[1] || '';

async function download() {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), TIMEOUT);
  try {
    const r = await fetch(`${CORE_URL}?t=${Date.now()}`, { cache: 'no-store', signal: ac.signal });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const code = await r.text();
    if (!/export\s+(async\s+)?function\s+activate\b/.test(code)) throw new Error('본체 모양이 아니에요');
    return code;
  } finally {
    clearTimeout(timer);
  }
}

async function run(code, api) {
  const url = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
  try {
    const mod = await import(/* @vite-ignore */ url);
    if (typeof mod.activate !== 'function') throw new Error('activate가 없어요');
    return mod.activate(api);
  } finally {
    URL.revokeObjectURL(url);
  }
}

export async function activate(api) {
  const cached = await api.store.get('__core', null);
  let fresh = null;
  try {
    fresh = await download();
  } catch (e) {
    console.warn('[자리 지킴이] 최신 본체를 받지 못했어요', e);
  }
  if (fresh) {
    try {
      const out = await run(fresh, api);
      if (fresh !== cached) {
        await api.store.set('__core', fresh);
        if (cached) api.toast(`자리 지킴이 ${versionOf(fresh) || '새 버전'}으로 업데이트했어요`, 'ok');
      }
      return out;
    } catch (e) {
      console.error('[자리 지킴이] 새 본체 실행 실패', e);
      if (!cached || cached === fresh) throw e;
      api.toast('자리 지킴이 새 버전에 문제가 있어 이전 버전으로 열어요', 'err');
    }
  }
  if (!cached) throw new Error('자리 지킴이 본체를 받지 못했어요. 연결을 확인하고 확장을 다시 켜 주세요.');
  return run(cached, api);
}
