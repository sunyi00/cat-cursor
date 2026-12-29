import { build } from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'dist');

fs.rmSync(dist, { recursive: true, force: true });
for (const dir of ['main', 'preload', 'renderer', 'sounds']) {
  fs.mkdirSync(path.join(dist, dir), { recursive: true });
}

const common = { bundle: true, sourcemap: false, minify: false, logLevel: 'info' };

await Promise.all([
  build({
    ...common,
    entryPoints: [path.join(root, 'src/main/index.ts')],
    outfile: path.join(dist, 'main/index.js'),
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    external: ['electron'],
  }),
  build({
    ...common,
    entryPoints: [path.join(root, 'src/preload/index.ts')],
    outfile: path.join(dist, 'preload/index.js'),
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    external: ['electron'],
  }),
  build({
    ...common,
    entryPoints: [path.join(root, 'src/renderer/catView.ts')],
    outfile: path.join(dist, 'renderer/catView.js'),
    platform: 'browser',
    format: 'iife',
    target: 'es2022',
  }),
  build({
    ...common,
    entryPoints: [path.join(root, 'src/renderer/popover.ts')],
    outfile: path.join(dist, 'renderer/popover.js'),
    platform: 'browser',
    format: 'iife',
    target: 'es2022',
  }),
]);

for (const html of ['cat.html', 'popover.html', 'picker.html']) {
  fs.copyFileSync(path.join(root, 'src/renderer', html), path.join(dist, 'renderer', html));
}
for (const f of fs.readdirSync(path.join(root, 'resources/sounds'))) {
  if (f.endsWith('.mp3')) {
    fs.copyFileSync(path.join(root, 'resources/sounds', f), path.join(dist, 'sounds', f));
  }
}
fs.copyFileSync(path.join(root, 'build/icon.png'), path.join(dist, 'icon.png'));
console.log('Bundled main, preload, renderer, sounds and icon into dist/.');
