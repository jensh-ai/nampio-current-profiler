// Assembles the published site in _site/. This is a copy, not a compilation:
// it only stamps the build id and the list of files for offline use.
// Usage: node scripts/build-site.mjs [build id]
import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';

const ROOT = new URL('..', import.meta.url).pathname;
const OUT = join(ROOT, '_site');
const CONTENT = ['index.html', 'styles.css', 'icon.svg', 'manifest.webmanifest', 'sw.js', 'src', 'LICENSE'];
const build = (process.argv[2] ?? process.env.GITHUB_SHA ?? 'local').slice(0, 12);
if (!/^[\w.-]+$/.test(build)) throw new Error(`Invalid build id: ${build}`);

rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT);
for (const name of CONTENT) cpSync(join(ROOT, name), join(OUT, name), { recursive: true });

const files = readdirSync(OUT, { recursive: true, withFileTypes: true })
	.filter((entry) => entry.isFile())
	.map((entry) => relative(OUT, join(entry.parentPath, entry.name)).replaceAll('\\', '/'))
	.filter((name) => name !== 'sw.js')
	.sort(); // a stable order keeps the output identical for identical input

replace('src/version.js', "BUILD_ID = 'dev'", `BUILD_ID = '${build}'`);
replace('sw.js', "BUILD = 'dev'", `BUILD = '${build}'`);
replace('sw.js', 'FILES = []', `FILES = ${JSON.stringify(['./', ...files])}`);
console.log(`_site: ${files.length + 1} files, build ${build}`);

function replace(name, from, to) {
	const path = join(OUT, name);
	const text = readFileSync(path, 'utf8');
	if (!text.includes(from)) throw new Error(`${name} does not contain ${from}`);
	writeFileSync(path, text.replace(from, to));
}
