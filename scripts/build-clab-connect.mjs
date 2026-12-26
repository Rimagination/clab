import { copyFileSync, mkdirSync } from 'node:fs';
import { build } from 'esbuild';

mkdirSync('connect/dist', { recursive: true });
for (const file of ['index.html', 'style.css', 'clab-logo.svg', 'manifest.webmanifest', 'sw.js', '_headers']) {
  copyFileSync('connect/public/' + file, 'connect/dist/' + file);
}
copyFileSync('build/icon-512.png', 'connect/dist/app-icon.png');
await build({
  entryPoints: ['connect/client.ts'],
  outfile: 'connect/dist/client.js',
  bundle: true,
  loader: { '.png': 'dataurl', '.svg': 'dataurl', '.webp': 'dataurl' },
  minify: true,
  target: 'es2022',
  format: 'esm',
});
