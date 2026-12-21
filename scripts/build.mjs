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

/**
 * Replaces comments and string/template literal contents with equal-length spaces
 * (preserving newlines and character offsets) so top-level `import`/`export` and
 * CSP sink checks never match comments or string literals.
 */
const REGEX_PRECEDERS = new Set(['=', '(', '[', '{', ',', ';', ':', '?', '!', '&', '|', '~', '^', '%', '<', '>']);
const REGEX_KEYWORDS = new Set(['return', 'throw', 'case', 'delete', 'void', 'typeof', 'instanceof', 'in', 'of', 'new', 'yield', 'await', 'else', 'do']);

export function maskNonCodeRegions(source) {
  const chars = Array.from(source);
  const len = source.length;
  let i = 0;
  let prevToken = '';
  let prevWasOp = true;
  const condParens = [];
  const tplDepthStack = [];

  const blank = (start, end) => {
    for (let k = start; k < end; k++) {
      if (chars[k] !== '\n' && chars[k] !== '\r') chars[k] = ' ';
    }
  };

  const consumeTemplateSpan = (fromIdx) => {
    let p = fromIdx + 1;
    while (p < len) {
      if (source[p] === '\\') {
        p += 2;
      } else if (source[p] === '`') {
        p += 1;
        blank(fromIdx, p);
        prevToken = '`';
        prevWasOp = false;
        return p;
      } else if (source[p] === '$' && source[p + 1] === '{') {
        p += 2;
        blank(fromIdx, p);
        tplDepthStack.push(0);
        prevToken = '${';
        prevWasOp = true;
        return p;
      } else {
        p += 1;
      }
    }
    blank(fromIdx, p);
    return p;
  };

  while (i < len) {
    const ch = source[i];
    const next = source[i + 1];
    if (/\s/.test(ch)) { i += 1; continue; }

    if (ch === '/' && next === '/') {
      const start = i;
      i += 2;
      while (i < len && source[i] !== '\n') i += 1;
      blank(start, i);
      continue;
    }
    if (ch === '/' && next === '*') {
      const start = i;
      i += 2;
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) i += 1;
      i = Math.min(len, i + 2);
      blank(start, i);
      continue;
    }
    if (ch === '`') {
      i = consumeTemplateSpan(i);
      continue;
    }
    if (tplDepthStack.length > 0) {
      if (ch === '{') {
        tplDepthStack[tplDepthStack.length - 1] += 1;
      } else if (ch === '}') {
        if (tplDepthStack[tplDepthStack.length - 1] === 0) {
          tplDepthStack.pop();
          i = consumeTemplateSpan(i);
          continue;
        }
        tplDepthStack[tplDepthStack.length - 1] -= 1;
      }
    }
    if (ch === "'" || ch === '"') {
      const quote = ch;
      const start = i;
      i += 1;
      while (i < len) {
        if (source[i] === '\\') i += 2;
        else if (source[i] === quote) { i += 1; break; }
        else i += 1;
      }
      blank(start, i);
      prevToken = quote;
      prevWasOp = false;
      continue;
    }
    if (ch === '/' && (prevWasOp || REGEX_KEYWORDS.has(prevToken))) {
      const start = i;
      i += 1;
      let inClass = false;
      while (i < len && source[i] !== '\n' && source[i] !== '\r') {
        if (source[i] === '\\') { i += 2; continue; }
        if (source[i] === '[') inClass = true;
        else if (source[i] === ']') inClass = false;
        else if (source[i] === '/' && !inClass) {
          i += 1;
          while (i < len && /[A-Za-z]/.test(source[i])) i += 1;
          break;
        }
        i += 1;
      }
      blank(start, i);
      prevToken = '/';
      prevWasOp = false;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const start = i;
      i += 1;
      while (i < len && /[A-Za-z0-9_$]/.test(source[i])) i += 1;
      prevToken = source.slice(start, i);
      prevWasOp = false;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      i += 1;
      while (i < len && /[0-9A-Za-z_.]/.test(source[i])) i += 1;
      prevToken = '0';
      prevWasOp = false;
      continue;
    }
    if ((ch === '+' || ch === '-') && next === ch) {
      prevToken = ch + ch;
      prevWasOp = false;
      i += 2;
      continue;
    }
    if (ch === '(') {
      condParens.push(prevToken === 'if' || prevToken === 'while' || prevToken === 'for' || prevToken === 'with');
      prevToken = ch;
      prevWasOp = true;
      i += 1;
      continue;
    }
    if (ch === ')') {
      prevWasOp = Boolean(condParens.pop());
      prevToken = ch;
      i += 1;
      continue;
    }
    prevToken = ch;
    prevWasOp = REGEX_PRECEDERS.has(ch) || ch === '+' || ch === '-' || ch === '*' || ch === '}';
    i += 1;
  }
  return chars.join('');
}

function parseImportSpecifiers(clause) {
  const trimmed = clause.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) {
    if (trimmed.startsWith('*')) {
      throw new Error(`Namespace import is not supported: ${clause}`);
    }
    return [{ imported: 'default', local: trimmed, aliased: true }];
  }
  return trimmed
    .slice(1, -1)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((item) => {
      const asMatch = item.match(/^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/);
      if (asMatch) return { imported: asMatch[1], local: asMatch[2], aliased: true };
      return { imported: item, local: item, aliased: false };
    });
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

export function analyzeModuleSource(source, relPath = '<module>', { allowAliases = true } = {}) {
  const masked = maskNonCodeRegions(source);
  const edits = [];
  const imports = [];
  const exports = [];

  const importRegex = /(?:^|\n)[ \t]*import\b([\s\S]*?);/g;
  let m;
  while ((m = importRegex.exec(masked)) !== null) {
    const stmtOffset = m[0].startsWith('\n') ? m.index + 1 : m.index;
    let stmtEnd = m.index + m[0].length;
    const lineEndIdx = source.indexOf('\n', stmtEnd);
    const restOfLine = lineEndIdx === -1 ? source.slice(stmtEnd) : source.slice(stmtEnd, lineEndIdx);
    if (/^[ \t]*(?:\/\/[^\r\n]*)?\r?$/.test(restOfLine)) {
      stmtEnd = lineEndIdx === -1 ? source.length : lineEndIdx;
    }

    const rawStmt = source.slice(stmtOffset, m.index + m[0].length);
    const rawNoComments = rawStmt
      .replace(/\/\*[\s\S]*?\*\//g, ' ')
      .replace(/\/\/[^\n]*/g, ' ')
      .trim();

    const priorNonImport = masked
      .slice(0, stmtOffset)
      .replace(/(?:^|\n)[ \t]*import\b[\s\S]*?;/g, ' ')
      .trim();
    if (priorNonImport.length > 0) {
      throw new Error(`[build] Mid-file import statement is not allowed in ${relPath}`);
    }

    const fromMatch = rawNoComments.match(/^import\s+([\s\S]*?)\s+from\s+['"]([^'"]+)['"]\s*;$/);
    const sideEffectMatch = !fromMatch ? rawNoComments.match(/^import\s+['"]([^'"]+)['"]\s*;$/) : null;
    if (!fromMatch && !sideEffectMatch) {
      throw new Error(`[build] Malformed import in ${relPath}: ${rawStmt.trim()}`);
    }

    const moduleSpec = fromMatch ? fromMatch[2] : sideEffectMatch[1];
    if (!/^\.\.?\//.test(moduleSpec)) {
      throw new Error(`[build] Non-relative import is not allowed in ${relPath}: ${rawStmt.trim()}`);
    }

    let specifiers = [];
    if (fromMatch) {
      const clause = fromMatch[1].trim();
      if (!allowAliases && (/\bas\b/.test(clause) || clause.startsWith('*'))) {
        throw new Error(`[build] Aliased or namespace import is not supported in ${relPath}: ${rawStmt.trim()}`);
      }
      specifiers = parseImportSpecifiers(clause);
    }

    imports.push({ specifiers, sourcePath: moduleSpec });
    edits.push({ start: stmtOffset, end: stmtEnd, replacement: '' });
  }

  const leftoverMasked = edits.reduceRight((acc, e) => acc.slice(0, e.start) + acc.slice(e.end), masked);
  if (/(?:^|\n)[ \t]*import(?:\s|\{|\*|['"])/.test(leftoverMasked)) {
    const badLine = source.split(/\r?\n/).find((l) => /^\s*import\b/.test(l)) || 'import';
    if (!/['"]\.\.?\/[^'"]+['"]/.test(badLine)) {
      throw new Error(`[build] Non-relative import is not allowed in ${relPath}: ${badLine.trim()}`);
    }
    throw new Error(`[build] Malformed or mid-file import statement is not allowed in ${relPath}`);
  }

  const exportDeclRegex =
    /(?:^|\n)([ \t]*)export\s+(?:default\s+)?(?=(?:async\s+)?(?:function|class|const|let|var)\b)/g;
  while ((m = exportDeclRegex.exec(masked)) !== null) {
    const hasLeadingNewline = m[0].startsWith('\n');
    const indentLen = m[1].length;
    const kwStart = m.index + (hasLeadingNewline ? 1 : 0) + indentLen;
    const kwEnd = m.index + m[0].length;
    edits.push({ start: kwStart, end: kwEnd, replacement: '' });

    const tailMasked = masked.slice(kwEnd);
    const fnOrClass = tailMasked.match(/^(?:async\s+)?(?:function|class)\s+([A-Za-z_$][\w$]*)/);
    if (fnOrClass) {
      exports.push({ local: fnOrClass[1], exported: fnOrClass[1] });
    } else {
      const varMatch = tailMasked.match(/^(?:const|let|var)\s+([^;\n]+)/);
      if (varMatch) {
        const rawDeclSlice = source.slice(kwEnd, kwEnd + varMatch[0].length);
        const declBody = rawDeclSlice.replace(/^(?:const|let|var)\s+/, '');
        for (const id of extractDeclaredIdentifiers(declBody)) {
          exports.push({ local: id, exported: id });
        }
      }
    }
  }

  const exportListRegex = /(?:^|\n)[ \t]*export\s*\{([^}]*)\}(?:\s*from\s*['"]([^'"]+)['"])?\s*;?/g;
  while ((m = exportListRegex.exec(masked)) !== null) {
    const stmtStart = m[0].startsWith('\n') ? m.index + 1 : m.index;
    const stmtEnd = m.index + m[0].length;
    const rawClause = source.slice(m.index + m[0].indexOf('{') + 1, m.index + m[0].indexOf('}'));
    const reExportFrom = m[2]
      ? source.slice(stmtStart, stmtEnd).match(/from\s*['"]([^'"]+)['"]/)?.[1] ?? null
      : null;

    if (reExportFrom && !/^\.\.?\//.test(reExportFrom)) {
      throw new Error(`[build] Non-relative re-export is not allowed in ${relPath}`);
    }

    const items = rawClause
      .replace(/\/\*[\s\S]*?\*\//g, ' ')
      .replace(/\/\/[^\n]*/g, ' ')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    const reExportSpecs = [];
    for (const item of items) {
      const asMatch = item.match(/^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/);
      const local = asMatch ? asMatch[1] : item;
      const exported = asMatch ? asMatch[2] : item;
      if (reExportFrom) reExportSpecs.push({ imported: local, local: `__reexport_${exported}`, exported });
      else exports.push({ local, exported });
    }

    if (reExportFrom) {
      imports.push({
        specifiers: reExportSpecs.map((s) => ({ imported: s.imported, local: s.local, aliased: true })),
        sourcePath: reExportFrom,
      });
      for (const s of reExportSpecs) exports.push({ local: s.local, exported: s.exported });
    }
    edits.push({ start: stmtStart, end: stmtEnd, replacement: '' });
  }

  edits.sort((a, b) => b.start - a.start);
  let out = source;
  for (const edit of edits) {
    out = out.slice(0, edit.start) + edit.replacement + out.slice(edit.end);
  }
  return { imports, exports, strippedCode: out.trim() };
}

export function transformModuleSource(source, relPath = '<module>') {
  return analyzeModuleSource(source, relPath, { allowAliases: false }).strippedCode;
}

function indentBlock(code, spaces = 2) {
  const pad = ' '.repeat(spaces);
  return code
    .split('\n')
    .map((line) => (line.trim().length > 0 ? pad + line : ''))
    .join('\n');
}

function assertCspAndSyntaxGates(code, label, { isClassicScript = false } = {}) {
  const masked = maskNonCodeRegions(code);
  for (const sink of FORBIDDEN_CSP_SINKS) {
    if (sink.re.test(masked)) {
      throw new Error(`[build] Forbidden CSP/Trusted-Types sink "${sink.name}" detected in ${label}`);
    }
  }
  if (isClassicScript) {
    new vm.Script(code, { filename: label });
  } else {
    const syntaxCheckBody = code.replace(/(?:^|\n)[ \t]*export\s*\{[^}]*\}\s*;?/g, '\n');
    new vm.Script(`(async () => {\n${syntaxCheckBody}\n})`, { filename: label });
  }
}

export function bundleEntry(entryRelPath, { wrapIife = false, bundleLabel = entryRelPath } = {}) {
  const visited = new Map();
  const ordered = [];

  function visit(relPath) {
    const normRel = relPath.split(path.sep).join('/');
    if (visited.has(normRel)) return visited.get(normRel);

    const absPath = path.resolve(ROOT_DIR, normRel);
    const raw = fs.readFileSync(absPath, 'utf8');
    const parsed = analyzeModuleSource(raw, normRel);
    const modInfo = {
      relPath: normRel,
      varName: `__mod_${visited.size}`,
      ...parsed,
      resolvedDeps: [],
    };
    visited.set(normRel, modInfo);

    for (const imp of parsed.imports) {
      const depAbs = path.resolve(path.dirname(absPath), imp.sourcePath);
      const depRel = path.relative(ROOT_DIR, depAbs).split(path.sep).join('/');
      const depMod = visit(depRel);
      modInfo.resolvedDeps.push({ specifiers: imp.specifiers, depMod });
    }
    ordered.push(modInfo);
    return modInfo;
  }

  const entryMod = visit(entryRelPath);
  const chunks = [];

  for (const mod of ordered) {
    const isEntry = mod === entryMod;
    const bindLines = mod.resolvedDeps
      .filter((d) => d.specifiers.length > 0)
      .map(({ specifiers, depMod }) => {
        const fields = specifiers
          .map((s) => (s.imported === s.local ? s.local : `${s.imported}: ${s.local}`))
          .join(', ');
        return `const { ${fields} } = ${depMod.varName};`;
      });

    const retFields = mod.exports
      .map((e) => (e.local === e.exported ? e.exported : `${e.exported}: ${e.local}`))
      .join(', ');

    const innerParts = [];
    if (bindLines.length > 0) innerParts.push(bindLines.join('\n'));
    if (mod.strippedCode) innerParts.push(mod.strippedCode);
    if (!wrapIife || !isEntry || retFields) {
      innerParts.push(`return { ${retFields} };`);
    }

    const header = `// --- ${mod.relPath} ---`;
    if (wrapIife && isEntry && !retFields) {
      chunks.push(`${header}\n(() => {\n${indentBlock(innerParts.join('\n\n'), 2)}\n})();`);
    } else {
      chunks.push(`${header}\nconst ${mod.varName} = (() => {\n${indentBlock(innerParts.join('\n\n'), 2)}\n})();`);
    }
  }

  if (!wrapIife && entryMod.exports.length > 0) {
    const expNames = entryMod.exports.map((e) => e.exported).join(', ');
    chunks.push(`const { ${expNames} } = ${entryMod.varName};\nexport { ${expNames} };`);
  }

  const joined = chunks.join('\n\n');
  const bundled = wrapIife ? `(() => {\n'use strict';\n\n${indentBlock(joined, 2)}\n})();\n` : `${joined}\n`;
  assertCspAndSyntaxGates(bundled, bundleLabel, { isClassicScript: wrapIife });
  return bundled;
}

export function bundleModules(relPaths, { wrapIife = false, bundleLabel = 'bundle' } = {}) {
  if (!Array.isArray(relPaths) || relPaths.length === 0) {
    throw new Error('[build] bundleModules requires at least one module path');
  }
  return bundleEntry(relPaths[relPaths.length - 1], { wrapIife, bundleLabel });
}

export function build() {
  fs.rmSync(DIST_DIR, { recursive: true, force: true });
  fs.mkdirSync(DIST_DIR, { recursive: true });

  const targets = [
    { entry: 'src/background/service-worker.mjs', out: 'service-worker.js', wrapIife: false },
    { entry: 'src/content/raf-keepalive-main.mjs', out: 'raf-keepalive-main.js', wrapIife: true },
    { entry: 'src/content/index.mjs', out: 'content.js', wrapIife: true },
    { entry: 'src/popup/popup.mjs', out: 'popup.js', wrapIife: false },
  ];

  for (const target of targets) {
    const bundled = bundleEntry(target.entry, {
      wrapIife: target.wrapIife,
      bundleLabel: `dist/${target.out}`,
    });
    fs.writeFileSync(path.join(DIST_DIR, target.out), bundled, 'utf8');
  }

  fs.copyFileSync(path.join(ROOT_DIR, 'src/popup/popup.html'), path.join(DIST_DIR, 'popup.html'));
  fs.copyFileSync(path.join(ROOT_DIR, 'src/popup/popup.css'), path.join(DIST_DIR, 'popup.css'));

  return {
    distDir: DIST_DIR,
    files: fs.readdirSync(DIST_DIR).sort(),
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const result = build();
  console.log(`Built ${result.files.length} files in dist/: ${result.files.join(', ')}`);
}
