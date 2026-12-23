// Small static server for development, without dependencies.
// Usage: node scripts/serve.mjs [port] [directory]
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, resolve, sep } from 'node:path';

const port = Number(process.argv[2] ?? 8000);
const root = resolve(process.argv[3] ?? new URL('..', import.meta.url).pathname);
const TYPES = {
	'.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
	'.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json', '.json': 'application/json',
};

createServer(async (request, response) => {
	try {
		const path = decodeURIComponent(new URL(request.url, 'http://localhost').pathname);
		const file = join(root, normalize(path.endsWith('/') ? `${path}index.html` : path));
		if (!file.startsWith(root + sep)) throw new Error('outside of the root');
		const body = await readFile(file);
		response.writeHead(200, { 'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream', 'Cache-Control': 'no-store' });
		response.end(body);
	} catch {
		response.writeHead(404).end('Not found');
	}
}).listen(port, '127.0.0.1', () => console.log(`Nampio: http://localhost:${port}/`));
