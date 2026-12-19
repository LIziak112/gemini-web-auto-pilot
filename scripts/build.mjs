import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const DIST_DIR = path.join(ROOT_DIR, 'dist');

const FORBIDDEN_CSP_SINKS = [
  { name: 'innerHTML', re: /\binnerHTML\b/ },
  { name: 'outerHTML', re: /\bouterHTML\b/ },
  { name: 'insertAdjacentHTML', re: /\binsertAdjacentHTML\b/ },
  { name: 'document.write', re: /\bdocument\.write\b/ },
  { name: 'eval(', re: /\beval\s*\(/ },
  { name: 'new Function(', re: /\bnew\s+Function\s*\(/ },
];

export function transformModuleSource(source, relPath = '<module>') {
  const lines = source.split(/\r?\n/);
  let i = 0;
  let inBlockComment = false;

  // Strictly strip ONLY contiguous header-level relative ESM imports so strings/templates below are untouched
  while (i < lines.length) {
    const trimmed = lines[i].trim();
    if (inBlockComment) {
      if (trimmed.includes('*/')) {
        inBlockComment = false;
      }
      i += 1;
      continue;
    }
    if (!trimmed || trimmed.startsWith('//')) {
      i += 1;
      continue;
    }
    if (trimmed.startsWith('/*')) {
      if (!trimmed.includes('*/')) {
        inBlockComment = true;
      }
      i += 1;
      continue;
    }
    if (!/^import(?:\s|\{|\*)/.test(trimmed)) {
      break;
    }

    const start = i;
    let stmt = lines[i];
    while (!stmt.includes(';') && i + 1 < lines.length) {
      i += 1;
      stmt += '\n' + lines[i];
    }

    if (/\bas\b/.test(stmt)) {
      throw new Error(`[build] Aliased or namespace import is not supported in ${relPath}: ${stmt.trim()}`);
    }
    const stmtNoComment = stmt.replace(/\/\/[^\n]*$/gm, '').trim();
    if (!/['"]\.\.?\/[^'"]+['"]\s*;$/.test(stmtNoComment)) {
      throw new Error(`[build] Non-relative import is not allowed in ${relPath}: ${stmt.trim()}`);
    }

    for (let k = start; k <= i; k++) {
      lines[k] = '';
    }
    i += 1;
  }

  const outLines = [];
  let inTemplate = false;
  let inMultiComment = false;

  for (let idx = 0; idx < lines.length; idx++) {
    let line = lines[idx];
    const activeOutsideLiteral = !inTemplate && !inMultiComment;

    if (activeOutsideLiteral) {
      if (/^\s*import\s+[\w*{]/.test(line)) {
        throw new Error(`[build] Mid-file import statement is not allowed in ${relPath}`);
      }
      line = line.replace(/^\s*export\s+\{[^;{}]*\}(?:\s+from\s+['"][^'"]+['"])?;\s*$/, '');
      line = line.replace(/^export\s+(?:default\s+)?(?=(?:async\s+)?(?:function|class|const|let|var)\b)/, '');
    }

    // Track multiline block comments & backtick template literals across lines
    let pos = 0;
    while (pos < line.length) {
      if (inMultiComment) {
        const endC = line.indexOf('*/', pos);
        if (endC === -1) break;
        inMultiComment = false;
        pos = endC + 2;
        continue;
      }
      if (inTemplate) {
        const ch = line[pos];
        if (ch === '\\') {
          pos += 2;
          continue;
        }
        if (ch === '`') {
          inTemplate = false;
        }
        pos += 1;
        continue;
      }
      const ch = line[pos];
      const next = line[pos + 1];
      if (ch === '/' && next === '/') break;
      if (ch === '/' && next === '*') {
        inMultiComment = true;
        pos += 2;
        continue;
      }
      if (ch === "'" || ch === '"') {
        const quote = ch;
        pos += 1;
        while (pos < line.length) {
          if (line[pos] === '\\') pos += 2;
          else if (line[pos] === quote) { pos += 1; break; }
          else pos += 1;
        }
        continue;
      }
      if (ch === '`') {
        inTemplate = true;
        pos += 1;
        continue;
      }
      pos += 1;
    }

    outLines.push(line);
  }

  return outLines.join('\n').trim();
}

function extractDeclaredIdentifiers(declBody) {
  return declBody
    .replace(/[{}[\]]/g, ' ')
    .split(',')
    .map((part) => {
      const lhs = part.split('=')[0].trim();
      const colonParts = lhs.split(':');
      return colonParts[colonParts.length - 1].trim();
    })
    .filter((id) => /^[A-Za-z_$][\w$]*$/.test(id));
}

function assertNoDuplicateTopLevelDecls(moduleEntries, bundleLabel) {
  const seen = new Map();
  const fnOrClassRegex = /^(?:async\s+)?(?:function|class)\s+([A-Za-z_$][\w$]*)\b/gm;
  const varDeclRegex = /^(?:const|let|var)\s+([^;\n]+)/gm;

  const recordSymbol = (symbol, relPath) => {
    const prev = seen.get(symbol);
    if (prev && prev !== relPath) {
      throw new Error(
        `[build] Duplicate top-level declaration "${symbol}" in ${bundleLabel}: defined in both ${prev} and ${relPath}`,
      );
    }
    seen.set(symbol, relPath);
  };

  for (const { relPath, code } of moduleEntries) {
    let match;
    while ((match = fnOrClassRegex.exec(code)) !== null) {
      recordSymbol(match[1], relPath);
    }
    while ((match = varDeclRegex.exec(code)) !== null) {
      for (const sym of extractDeclaredIdentifiers(match[1])) {
        recordSymbol(sym, relPath);
      }
    }
  }
}

function assertCspAndSyntaxGates(code, bundleLabel, { isClassicScript = false } = {}) {
  for (const sink of FORBIDDEN_CSP_SINKS) {
    if (sink.re.test(code)) {
      throw new Error(`[build] Forbidden CSP sink "${sink.name}" detected in ${bundleLabel}`);
    }
  }
  if (/\.then\s*\(|\.catch\s*\(/.test(code)) {
    throw new Error(`[build] Promise .then()/.catch() chain detected in ${bundleLabel} (use async/await)`);
  }
  if (isClassicScript) {
    new vm.Script(code, { filename: bundleLabel });
  } else if (typeof vm.SourceTextModule === 'function') {
    new vm.SourceTextModule(code, { identifier: bundleLabel });
  } else {
    // Parse ESM bundle by stripping top-level export keywords in a scratch syntax check
    const syntaxProbe = code
      .replace(/^export\s+(?:default\s+)?(?=(?:async\s+)?(?:function|class|const|let|var)\b)/gm, '')
      .replace(/^\s*export\s+\{[^;{}]*\};\s*$/gm, '');
    new vm.Script(`(async () => {\n${syntaxProbe}\n})`, { filename: bundleLabel });
  }
}

export function bundleModules(relPaths, { wrapIife = false, bundleLabel = 'bundle' } = {}) {
  const entries = relPaths.map((relPath) => {
    const absPath = path.join(ROOT_DIR, relPath);
    const raw = fs.readFileSync(absPath, 'utf8');
    const code = transformModuleSource(raw, relPath);
    return { relPath, code };
  });

  assertNoDuplicateTopLevelDecls(entries, bundleLabel);

  const body = entries.map((e) => `// --- ${e.relPath} ---\n${e.code}`).join('\n\n');
  const bundled = wrapIife ? `(() => {\n'use strict';\n\n${body}\n})();\n` : `${body}\n`;

  assertCspAndSyntaxGates(bundled, bundleLabel, { isClassicScript: wrapIife });
  return bundled;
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
