/* 포토드라이브 오프라인 지원 + 안드로이드 '공유' 메뉴로 사진 받기
 * 앱 파일을 고치면 CACHE 버전을 올리세요. (사진 자체는 IndexedDB에 있어 캐시와 무관합니다) */
const CACHE = 'photodrive-v1';
const INBOX = 'photodrive-inbox';
const ASSETS = [
  './', './index.html', './style.css', './app.js', './db.js', './media.js', './zip.js',
  './icon.svg', './icon-192.png', './icon-180.png', './manifest.webmanifest',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(ASSETS)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  // 같은 출처의 근무표 앱 캐시(shift-*)와 공유 받은 사진(INBOX)은 건드리지 않음
  e.waitUntil(caches.keys()
    .then((ks) => Promise.all(ks.filter((k) => k.startsWith('photodrive-v') && k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);

  // 다른 앱에서 '공유 → 포토드라이브'로 보낸 사진: 잠시 보관했다가 앱이 열리면 가져감
  if (e.request.method === 'POST' && url.pathname.endsWith('/share-target')) {
    e.respondWith((async () => {
      try {
        const form = await e.request.formData();
        const box = await caches.open(INBOX);
        let n = 0;
        for (const f of form.getAll('photos')) {
          if (!(f instanceof File)) continue;
          await box.put(`./__inbox/${Date.now()}-${n++}`, new Response(f, {
            headers: {
              'content-type': f.type || 'application/octet-stream',
              'x-name': encodeURIComponent(f.name || ''),
              'x-modified': String(f.lastModified || Date.now()),
            },
          }));
        }
      } catch { /* 받지 못한 파일은 무시하고 앱을 엶 */ }
      return Response.redirect('./?shared=1', 303);
    })());
    return;
  }

  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  // 네트워크 우선, 실패하면 캐시 (업데이트가 바로 반영되도록)
  e.respondWith(
    fetch(e.request)
      .then((r) => {
        if (r.ok) { const cp = r.clone(); caches.open(CACHE).then((c) => c.put(e.request, cp)); }
        return r;
      })
      .catch(() => caches.match(e.request, { ignoreSearch: true }).then((r) => r || caches.match('./index.html'))),
  );
});
