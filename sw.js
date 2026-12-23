// Service worker of the published site. BUILD and FILES are filled in by
// scripts/build-site.mjs; the file is not used during development.
const BUILD = 'dev';
const FILES = [];
const CACHE = `nampio-${BUILD}`;

self.addEventListener('install', (event) => {
	// All or nothing: a version is only installed when it is complete. No
	// skipWaiting() here, the running version stays until the user switches.
	event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(FILES.map((file) => new Request(file, { cache: 'reload' })))));
});

self.addEventListener('activate', (event) => {
	event.waitUntil((async () => {
		for (const key of await caches.keys()) {
			if (key.startsWith('nampio-') && key !== CACHE) await caches.delete(key);
		}
		await self.clients.claim();
	})());
});

self.addEventListener('message', (event) => {
	if (event.data === 'activate') self.skipWaiting();
});

self.addEventListener('fetch', (event) => {
	if (event.request.method !== 'GET' || new URL(event.request.url).origin !== location.origin) return;
	event.respondWith((async () => {
		const cache = await caches.open(CACHE);
		const target = event.request.mode === 'navigate' ? './' : event.request;
		return (await cache.match(target, { ignoreSearch: true })) ?? fetch(event.request);
	})());
});
