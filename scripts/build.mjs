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

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return',
  'throw',
  'case',
  'delete',
  'void',
  'typeof',
  'instanceof',
  'in',
  'of',
  'new',
  'yield',
  'await',
  'else',
  'do',
]);

const CONDITION_PAREN_KEYWORDS = new Set(['if', 'while', 'for', 'with']);

const OBJECT_LITERAL_PRECEDING_PUNCTS = new Set([
  '=',
  '(',
  '[',
  ',',
  '?',
  ':',
]);

const OBJECT_LITERAL_PRECEDING_KEYWORDS = new Set([
  'return',
  'throw',
  'case',
  'yield',
  'await',
]);

const REGEX_PRECEDING_PUNCTS = new Set([
  '(',
  '[',
  '{',
  '=',
  ':',
  ';',
  ',',
  '!',
  '&',
  '|',
  '?',
  '+',
  '-',
  '*',
  '~',
  '^',
  '%',
  '<',
  '>',
  '=>',
]);

/**
 * Token-aware JS lexical masker: blanks comments, strings, template literals, and regex literals
 * into equal-length spaces (preserving newlines and character offsets), distinguishing `++`/`--`
 * division, `if (...) /re/`, and statement-block `}` vs object-literal `}` boundaries.
 */
export function maskNonCodeRegions(source) {
  const len = source.length;
  const chars = Array.from(source);
  let i = 0;
  let lastToken = null; // { type: 'kw'|'ident'|'num'|'str'|'regex'|'punct', value, closesCond?, closesBlock? }
  const parenStack = [];
  const braceStack = [];
  const templateBraceDepthStack = [];

  const blankRange = (start, end) => {
    for (let k = start; k < end; k++) {
      if (chars[k] !== '\n' && chars[k] !== '\r') {
        chars[k] = ' ';
      }
    }
  };

  const canStartRegex = () => {
    if (!lastToken) return true;
    if (lastToken.type === 'kw') {
      return REGEX_PRECEDING_KEYWORDS.has(lastToken.value);
    }
    if (lastToken.type === 'punct') {
      if (REGEX_PRECEDING_PUNCTS.has(lastToken.value)) return true;
      if (lastToken.value === ')' && lastToken.closesCond) return true;
      if (lastToken.value === '}' && lastToken.closesBlock) return true;
    }
    return false;
  };

  const isObjectLiteralOpenBrace = () => {
    if (!lastToken) return false;
    if (lastToken.type === 'punct' && OBJECT_LITERAL_PRECEDING_PUNCTS.has(lastToken.value)) {
      return true;
    }
    if (lastToken.type === 'kw' && OBJECT_LITERAL_PRECEDING_KEYWORDS.has(lastToken.value)) {
      return true;
    }
    return false;
  };

  const consumeTemplateTail = (openBacktickIdx) => {
    let pos = openBacktickIdx + 1;
    while (pos < len) {
      const c = source[pos];
      if (c === '\\') {
        pos += 2;
        continue;
      }
      if (c === '`') {
        blankRange(openBacktickIdx, pos + 1);
        lastToken = { type: 'str', value: '`' };
        return pos + 1;
      }
      if (c === '$' && source[pos + 1] === '{') {
        blankRange(openBacktickIdx, pos + 2);
        templateBraceDepthStack.push(0);
        lastToken = { type: 'punct', value: '${' };
        return pos + 2;
      }
      pos += 1;
    }
    blankRange(openBacktickIdx, len);
    return len;
  };

  while (i < len) {
    const ch = source[i];
    const next = source[i + 1];

    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }

    if (ch === '/' && next === '/') {
      const start = i;
      i += 2;
      while (i < len && source[i] !== '\n') i += 1;
      blankRange(start, i);
      continue;
    }

    if (ch === '/' && next === '*') {
      const start = i;
      i += 2;
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) i += 1;
      i = Math.min(len, i + 2);
      blankRange(start, i);
      continue;
    }

    if (templateBraceDepthStack.length > 0 && ch === '}') {
      const topDepth = templateBraceDepthStack[templateBraceDepthStack.length - 1];
      if (topDepth === 0) {
        templateBraceDepthStack.pop();
        i = consumeTemplateTail(i);
        continue;
      }
      templateBraceDepthStack[templateBraceDepthStack.length - 1] -= 1;
    }

    if (ch === "'" || ch === '"') {
      const quote = ch;
      const start = i;
      i += 1;
      while (i < len) {
        if (source[i] === '\\') {
          i += 2;
        } else if (source[i] === quote) {
          i += 1;
          break;
        } else {
          i += 1;
        }
      }
      blankRange(start, i);
      lastToken = { type: 'str', value: quote };
      continue;
    }

    if (ch === '`') {
      i = consumeTemplateTail(i);
      continue;
    }

    if (ch === '/' && canStartRegex()) {
      const start = i;
      i += 1;
      let inCharClass = false;
      while (i < len) {
        const rc = source[i];
        if (rc === '\\') {
          i += 2;
          continue;
        }
        if (rc === '[') inCharClass = true;
        else if (rc === ']') inCharClass = false;
        else if (rc === '/' && !inCharClass) {
          i += 1;
          while (i < len && /[A-Za-z]/.test(source[i])) i += 1;
          break;
        } else if (rc === '\n' || rc === '\r') {
          break;
        }
        i += 1;
      }
      blankRange(start, i);
      lastToken = { type: 'regex', value: '/' };
      continue;
    }

    if (/[A-Za-z_$]/.test(ch)) {
      const start = i;
      i += 1;
      while (i < len && /[A-Za-z0-9_$]/.test(source[i])) i += 1;
      const word = source.slice(start, i);
      const isKw =
        REGEX_PRECEDING_KEYWORDS.has(word) ||
        CONDITION_PAREN_KEYWORDS.has(word) ||
        OBJECT_LITERAL_PRECEDING_KEYWORDS.has(word) ||
        word === 'function' ||
        word === 'class';
      lastToken = { type: isKw ? 'kw' : 'ident', value: word };
      continue;
    }

    if (/[0-9]/.test(ch)) {
      i += 1;
      while (i < len && /[0-9A-Za-z_.]/.test(source[i])) i += 1;
      lastToken = { type: 'num', value: '0' };
      continue;
    }

    if (ch === '(') {
      const isCond = Boolean(
        lastToken && lastToken.type === 'kw' && CONDITION_PAREN_KEYWORDS.has(lastToken.value),
      );
      parenStack.push(isCond);
      lastToken = { type: 'punct', value: '(' };
      i += 1;
      continue;
    }

    if (ch === ')') {
      const closesCond = parenStack.length > 0 ? parenStack.pop() : false;
      lastToken = { type: 'punct', value: ')', closesCond };
      i += 1;
      continue;
    }

    if (ch === '{') {
      if (templateBraceDepthStack.length > 0) {
        templateBraceDepthStack[templateBraceDepthStack.length - 1] += 1;
      }
      const isBlock = !isObjectLiteralOpenBrace();
      braceStack.push(isBlock);
      lastToken = { type: 'punct', value: '{' };
      i += 1;
      continue;
    }

    if (ch === '}') {
      const closesBlock = braceStack.length > 0 ? braceStack.pop() : true;
      lastToken = { type: 'punct', value: '}', closesBlock };
      i += 1;
      continue;
    }

    // Multi-char operators that affect regex vs division disambiguation (`++`, `--`, `=>`)
    if ((ch === '+' && next === '+') || (ch === '-' && next === '-')) {
      lastToken = { type: 'punct', value: ch + next };
      i += 2;
      continue;
    }
    if (ch === '=' && next === '>') {
      lastToken = { type: 'punct', value: '=>' };
      i += 2;
      continue;
    }

    lastToken = { type: 'punct', value: ch };
    i += 1;
  }

  return chars.join('');
}

function parseImportSpecifiers(clause) {
  const trimmed = clause.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('*')) {
    const nsMatch = trimmed.match(/^\*\s+as\s+([A-Za-z_$][\w$]*)$/);
    if (!nsMatch) throw new Error(`Unsupported namespace import clause: ${clause}`);
    return [{ imported: '*', local: nsMatch[1] }];
  }
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) {
    throw new Error(`Default imports are not supported in internal modules: ${clause}`);
  }
  const inner = trimmed.slice(1, -1).trim();
  if (!inner) return [];
  return inner
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((part) => {
      const asMatch = part.match(/^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/);
      if (asMatch) {
        return { imported: asMatch[1], local: asMatch[2], aliased: true };
      }
      if (!/^[A-Za-z_$][\w$]*$/.test(part)) {
        throw new Error(`Invalid import specifier "${part}"`);
      }
      return { imported: part, local: part, aliased: false };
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

    const beforeMasked = masked.slice(0, stmtOffset);
    const priorNonImport = beforeMasked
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
      if (!allowAliases && /\bas\b/.test(clause)) {
        throw new Error(
          `[build] Aliased or namespace import is not supported in ${relPath}: ${rawStmt.trim()}`,
        );
      }
      specifiers = parseImportSpecifiers(clause);
    }

    imports.push({ specifiers, sourcePath: moduleSpec });
    edits.push({ start: stmtOffset, end: stmtEnd, replacement: '' });
  }

  const leftoverMasked = edits.reduceRight(
    (acc, e) => acc.slice(0, e.start) + acc.slice(e.end),
    masked,
  );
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

  const exportListRegex =
    /(?:^|\n)[ \t]*export\s*\{([^}]*)\}(?:\s*from\s*['"]([^'"]+)['"])?\s*;?/g;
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
      if (reExportFrom) {
        reExportSpecs.push({ imported: local, local: `__reexport_${exported}`, exported });
      } else {
        exports.push({ local, exported });
      }
    }

    if (reExportFrom) {
      imports.push({
        specifiers: reExportSpecs.map((s) => ({
          imported: s.imported,
          local: s.local,
          aliased: true,
        })),
        sourcePath: reExportFrom,
      });
      for (const s of reExportSpecs) {
        exports.push({ local: s.local, exported: s.exported });
      }
    }

    edits.push({ start: stmtStart, end: stmtEnd, replacement: '' });
  }

  edits.sort((a, b) => b.start - a.start);
  let out = source;
  for (const edit of edits) {
    out = out.slice(0, edit.start) + edit.replacement + out.slice(edit.end);
  }

  return {
    imports,
    exports,
    strippedCode: out.trim(),
  };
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

function makeModuleVarName(relPath, index) {
  const base = path.basename(relPath, path.extname(relPath)).replace(/[^A-Za-z0-9_$]/g, '_');
  return `__gwap_m${index}_${base}`;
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
    const syntaxProbe = code
      .replace(/^export\s+(?:default\s+)?(?=(?:async\s+)?(?:function|class|const|let|var)\b)/gm, '')
      .replace(/^\s*export\s+\{[^;{}]*\};\s*$/gm, '');
    new vm.Script(`(async () => {\n${syntaxProbe}\n})`, { filename: bundleLabel });
  }
}

export function bundleEntry(entryRelPath, { wrapIife = false, bundleLabel = entryRelPath } = {}) {
  const visited = new Set();
  const visiting = new Set();
  const ordered = [];

  function visit(relPath) {
    const normRel = relPath.split(path.sep).join('/');
    if (visited.has(normRel)) return normRel;
    if (visiting.has(normRel)) {
      throw new Error(`[build] Circular dependency detected involving ${normRel}`);
    }
    visiting.add(normRel);

    const absPath = path.join(ROOT_DIR, normRel);
    if (!fs.existsSync(absPath)) {
      throw new Error(`[build] Missing imported module "${normRel}"`);
    }
    const raw = fs.readFileSync(absPath, 'utf8');
    const analysis = analyzeModuleSource(raw, normRel, { allowAliases: true });

    const resolvedDeps = [];
    for (const imp of analysis.imports) {
      const targetAbs = path.resolve(path.dirname(absPath), imp.sourcePath);
      const targetRel = path.relative(ROOT_DIR, targetAbs).split(path.sep).join('/');
      visit(targetRel);
      resolvedDeps.push({ ...imp, targetRel });
    }

    visiting.delete(normRel);
    visited.add(normRel);
    ordered.push({
      relPath: normRel,
      imports: resolvedDeps,
      exports: analysis.exports,
      strippedCode: analysis.strippedCode,
    });
    return normRel;
  }

  visit(entryRelPath);

  const moduleVarByPath = new Map();
  ordered.forEach((mod, idx) => {
    moduleVarByPath.set(mod.relPath, makeModuleVarName(mod.relPath, idx));
  });

  const chunks = [];
  for (let idx = 0; idx < ordered.length; idx++) {
    const mod = ordered[idx];
    const modVar = moduleVarByPath.get(mod.relPath);
    const isEntry = idx === ordered.length - 1;

    const importBindings = [];
    for (const imp of mod.imports) {
      const depVar = moduleVarByPath.get(imp.targetRel);
      const nsSpecs = imp.specifiers.filter((s) => s.imported === '*');
      const namedSpecs = imp.specifiers.filter((s) => s.imported !== '*');

      for (const ns of nsSpecs) {
        importBindings.push(`const ${ns.local} = ${depVar};`);
      }
      if (namedSpecs.length > 0) {
        const fields = namedSpecs
          .map((s) => (s.imported === s.local ? s.local : `${s.imported}: ${s.local}`))
          .join(', ');
        importBindings.push(`const { ${fields} } = ${depVar};`);
      }
    }

    const uniqueExports = [];
    const seenExported = new Set();
    for (const exp of mod.exports) {
      if (!seenExported.has(exp.exported)) {
        seenExported.add(exp.exported);
        uniqueExports.push(exp);
      }
    }

    const returnFields = uniqueExports
      .map((e) => (e.local === e.exported ? e.exported : `${e.exported}: ${e.local}`))
      .join(', ');

    const innerParts = [];
    if (importBindings.length > 0) {
      innerParts.push(importBindings.join('\n'));
    }
    if (mod.strippedCode) {
      innerParts.push(mod.strippedCode);
    }
    if (uniqueExports.length > 0 && (!isEntry || !wrapIife)) {
      innerParts.push(`return Object.freeze({ ${returnFields} });`);
    }

    const closureBody = indentBlock(innerParts.join('\n\n'), 2);
    if (isEntry && wrapIife) {
      chunks.push(`// --- ${mod.relPath} ---\n(() => {\n${closureBody}\n})();`);
    } else {
      chunks.push(`// --- ${mod.relPath} ---\nconst ${modVar} = (() => {\n${closureBody}\n})();`);
      if (isEntry && !wrapIife && uniqueExports.length > 0) {
        const entryDestructure = uniqueExports.map((e) => e.exported).join(', ');
        chunks.push(`const { ${entryDestructure} } = ${modVar};\nexport { ${entryDestructure} };`);
      }
    }
  }

  const joined = chunks.join('\n\n');
  const bundled = wrapIife
    ? `(() => {\n'use strict';\n\n${indentBlock(joined, 2)}\n})();\n`
    : `${joined}\n`;

  assertCspAndSyntaxGates(bundled, bundleLabel, { isClassicScript: wrapIife });
  return bundled;
}

export function bundleModules(relPaths, { wrapIife = false, bundleLabel = 'bundle' } = {}) {
  if (!Array.isArray(relPaths) || relPaths.length === 0) {
    throw new Error('[build] bundleModules requires at least one module path');
  }
  return bundleEntry(relPaths[relPaths.length - 1], { wrapIife, bundleLabel });
}

function assertChromePlatformInvariants() {
  const contractsRaw = fs.readFileSync(path.join(ROOT_DIR, 'src/shared/contracts.mjs'), 'utf8');
  const alarmRegex = /ALARM_NAME\s*=\s*['"]([^'"]*)['"]/g;
  let match;
  while ((match = alarmRegex.exec(contractsRaw)) !== null) {
    const byteLen = Buffer.byteLength(match[1], 'utf8');
    if (byteLen === 0 || byteLen > 1024) {
      throw new Error(`[build] Chrome 150+ alarm name must be 1..1024 UTF-8 bytes (got ${byteLen})`);
    }
  }
}

export function build() {
  assertChromePlatformInvariants();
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
