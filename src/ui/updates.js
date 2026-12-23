// Offline use and updates. The service worker keeps one complete version of
// the app; a newer one is only used after the user agreed. The app must never
// stop working or change just because a new version exists.
import { BUILD_ID } from '../version.js';
import { toast } from './dom.js';

export async function watchForUpdates() {
	// Only published builds have a service worker, see scripts/build-site.mjs.
	if (BUILD_ID === 'dev' || !navigator.serviceWorker) return;
	try {
		const registration = await navigator.serviceWorker.register('sw.js');
		const offer = (worker) => {
			toast('A new version of Nampio is ready.', {
				action: {
					label: 'Switch', sticky: true,
					run: () => {
						navigator.serviceWorker.addEventListener('controllerchange', () => location.reload(), { once: true });
						worker.postMessage('activate');
					},
				},
			});
		};
		if (registration.waiting && navigator.serviceWorker.controller) offer(registration.waiting);
		registration.addEventListener('updatefound', () => {
			const worker = registration.installing;
			worker?.addEventListener('statechange', () => {
				if (worker.state === 'installed' && navigator.serviceWorker.controller) offer(worker);
			});
		});
	} catch {
		// Without a service worker the app simply loads from the network.
	}
}
