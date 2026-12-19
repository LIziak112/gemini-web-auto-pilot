import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { build } from './build.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

export function packExtension() {
  build();
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'manifest.json'), 'utf8'));
  const outName = `gemini-web-auto-pilot-v${manifest.version}.zip`;
  const outPath = path.join(ROOT_DIR, outName);

  const runtimeFiles = [
    'manifest.json',
    'icons/icon-16.png',
    'icons/icon-48.png',
    'icons/icon-128.png',
    'dist/service-worker.js',
    'dist/content.js',
    'dist/popup.html',
    'dist/popup.css',
    'dist/popup.js',
  ];

  for (const rel of runtimeFiles) {
    const abs = path.join(ROOT_DIR, rel);
    if (!fs.existsSync(abs)) {
      throw new Error(`[pack] Missing required runtime file: ${rel}`);
    }
  }

  if (fs.existsSync(outPath)) {
    fs.rmSync(outPath, { force: true });
  }

  // Build flat root-manifest ZIP via Python stdlib zipfile for cross-platform determinism
  const pyScript = [
    'import sys, zipfile',
    'out_zip = sys.argv[1]',
    'files = sys.argv[2:]',
    'with zipfile.ZipFile(out_zip, "w", compression=zipfile.ZIP_DEFLATED) as zf:',
    '    for rel in files:',
    '        zf.write(rel, arcname=rel)',
  ].join('\n');

  execFileSync('python3', ['-c', pyScript, outPath, ...runtimeFiles], { cwd: ROOT_DIR });
  return { outPath, version: manifest.version, files: runtimeFiles };
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const res = packExtension();
  console.log(`Packed root-manifest extension: ${path.basename(res.outPath)} (${res.files.length} files)`);
}
