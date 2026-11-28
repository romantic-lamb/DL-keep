// 자리 지킴이 (DL-keep) — 완료 알림을 받아 띄우는 파일 (service worker)
// 드림랜드 폴더의 extensions/dl-keep-sw/sw.js 에 둔다. 도우미가 보낸 알림을 받아 띄우고, 누르면 드림랜드를 연다.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('push', e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch { /* 글이 없거나 깨졌으면 기본 문구 */ }
  e.waitUntil(self.registration.showNotification(d.title || 'Dreamland', { body: d.body || '답변이 도착했어요', tag: d.tag || 'dl-keep', icon: '/css/apple-touch-icon.png', data: { url: d.url || '/' } }));
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  e.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of all) if ('focus' in c) return c.focus();
    return self.clients.openWindow((e.notification.data && e.notification.data.url) || '/');
  })());
});
