import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const DIST_DIR = path.join(ROOT_DIR, 'dist');

function transformModuleSource(source) {
  let out = source;

  out = out.replace(
    /^\s*import\s+crypto\s+from\s+['"]node:crypto['"];\s*$/gm,
    'const crypto = globalThis.crypto;',
  );

  out = out.replace(
    /^\s*import\s+(?:[\s\S]*?\s+from\s+)?['"]\.\.?\/[^'"]+['"];\s*$/gm,
    '',
  );

  out = out.replace(/^\s*export\s+\{[\s\S]*?\}(?:\s+from\s+['"][^'"]+['"])?;\s*$/gm, '');

  out = out.replace(/^export\s+(default\s+)?(?=(?:async\s+)?(?:function|class|const|let|var)\b)/gm, '');

  return out.trim();
}

function assertNoDuplicateTopLevelDecls(moduleEntries, bundleLabel) {
  const seen = new Map();
  const declRegex = /^(?:async\s+)?(?:function|class|const|let|var)\s+([A-Za-z_$][\w$]*)\b/gm;

  for (const { relPath, code } of moduleEntries) {
    let match;
    while ((match = declRegex.exec(code)) !== null) {
      const symbol = match[1];
      const prev = seen.get(symbol);
      if (prev) {
        throw new Error(
          `[build] Duplicate top-level declaration "${symbol}" in ${bundleLabel}: defined in both ${prev} and ${relPath}`,
        );
      }
      seen.set(symbol, relPath);
    }
  }
}

function bundleModules(relPaths, { wrapIife = false, bundleLabel = 'bundle' } = {}) {
  const entries = relPaths.map((relPath) => {
    const absPath = path.join(ROOT_DIR, relPath);
    const raw = fs.readFileSync(absPath, 'utf8');
    const code = transformModuleSource(raw);
    return { relPath, code };
  });

  assertNoDuplicateTopLevelDecls(entries, bundleLabel);

  const body = entries.map((e) => `// --- ${e.relPath} ---\n${e.code}`).join('\n\n');
  if (wrapIife) {
    return `(() => {\n'use strict';\n\n${body}\n})();\n`;
  }
  return `${body}\n`;
}

export function build() {
  fs.rmSync(DIST_DIR, { recursive: true, force: true });
  fs.mkdirSync(DIST_DIR, { recursive: true });

  // 1. Background service worker (ES module)
  const swBundle = bundleModules(
    [
      'src/shared/contracts.mjs',
      'src/background/tab-registry.mjs',
      'src/background/service-worker.mjs',
    ],
    { bundleLabel: 'dist/service-worker.js' },
  );
  fs.writeFileSync(path.join(DIST_DIR, 'service-worker.js'), swBundle, 'utf8');

  // 2. MAIN-world background requestAnimationFrame keepalive (classic IIFE)
  const rafBundle = bundleModules(
    ['src/content/raf-keepalive-main.mjs'],
    { wrapIife: true, bundleLabel: 'dist/raf-keepalive-main.js' },
  );
  fs.writeFileSync(path.join(DIST_DIR, 'raf-keepalive-main.js'), rafBundle, 'utf8');

  // 3. ISOLATED-world content script (classic IIFE)
  const contentBundle = bundleModules(
    [
      'src/shared/contracts.mjs',
      'src/shared/dom-walker.mjs',
      'src/shared/matcher.mjs',
      'src/content/circuit-breaker.mjs',
      'src/content/click-dispatcher.mjs',
      'src/content/engine.mjs',
      'src/content/hud.mjs',
      'src/content/index.mjs',
    ],
    { wrapIife: true, bundleLabel: 'dist/content.js' },
  );
  fs.writeFileSync(path.join(DIST_DIR, 'content.js'), contentBundle, 'utf8');

  // 4. Popup JS (ES module)
  const popupBundle = bundleModules(
    [
      'src/shared/contracts.mjs',
      'src/popup/popup.mjs',
    ],
    { bundleLabel: 'dist/popup.js' },
  );
  fs.writeFileSync(path.join(DIST_DIR, 'popup.js'), popupBundle, 'utf8');

  // 5. Popup HTML & CSS
  fs.copyFileSync(
    path.join(ROOT_DIR, 'src/popup/popup.html'),
    path.join(DIST_DIR, 'popup.html'),
  );
  fs.copyFileSync(
    path.join(ROOT_DIR, 'src/popup/popup.css'),
    path.join(DIST_DIR, 'popup.css'),
  );

  return {
    distDir: DIST_DIR,
    files: fs.readdirSync(DIST_DIR).sort(),
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const result = build();
  console.log(`Built ${result.files.length} files in dist/: ${result.files.join(', ')}`);
}
