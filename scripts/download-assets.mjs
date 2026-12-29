#!/usr/bin/env node
// Download the deployed frontend files from the live Pages site into
// frontend/, completing the repo (binary art, icons, font, and the exact
// deployed index/game/app files, which could not be faithfully recovered
// from rendered page text during the 2026-12-29 source restoration).
//
// Usage: node scripts/download-assets.mjs [baseUrl]
//   baseUrl defaults to https://xingyun-baye.pages.dev
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const BASE = (process.argv[2] || 'https://xingyun-baye.pages.dev').replace(/\/$/, '');
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', 'frontend');

const files = new Set([
  'index.html',
  'game.html',
  'offline.html',
  'manifest.webmanifest',
  'robots.txt',
  'sw.js',
  'assets/app/app.85789d9c8f58.js',
  'assets/app/app.85789d9c8f58.css',
  'assets/fonts/xingyun-sc.6c6bc3a1fc77.woff2',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/icon-maskable-512.png',
  'assets/art/manifest.json',
]);

// Art listed in the in-repo manifest (122 files).
const manifest = JSON.parse(
  await readFile(join(ROOT, 'assets/art/manifest.json'), 'utf8'));
for (const [group, entries] of Object.entries(manifest)) {
  if (group === '_meta') continue;
  for (const rel of Object.values(entries)) files.add(`assets/art/${rel}`);
}
// Commander avatars (32) and map thumbnails (34) exist in the deployment but
// are not listed in manifest.json; their names follow the same pattern.
for (const id of Object.keys(manifest.commanders)) {
  files.add(`assets/art/commanders/avatar/${id}.webp`);
}
for (const id of Object.keys(manifest.maps)) {
  files.add(`assets/art/maps/thumb/${id}.webp`);
}

let ok = 0;
const failed = [];
for (const rel of [...files].sort()) {
  try {
    const res = await fetch(`${BASE}/${rel}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    const dest = join(ROOT, rel);
    await mkdir(dirname(dest), { recursive: true });
    await writeFile(dest, buf);
    ok++;
  } catch (err) {
    failed.push(`${rel} (${err.message})`);
  }
}
console.log(`downloaded ${ok}/${files.size} files from ${BASE}`);
if (failed.length) {
  console.log('failed:\n  ' + failed.join('\n  '));
  process.exitCode = 1;
}
