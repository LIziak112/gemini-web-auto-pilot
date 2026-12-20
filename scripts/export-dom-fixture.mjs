import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);

const PRESERVED_ATTRS = new Set([
  'id',
  'class',
  'role',
  'type',
  'disabled',
  'hidden',
  'inert',
  'contenteditable',
  'aria-label',
  'aria-disabled',
  'aria-hidden',
  'aria-modal',
  'data-test-id',
  'data-card-style',
  'data-compact',
  'slot',
]);

const ACTION_OR_HEADER_TAGS = new Set([
  'BUTTON',
  'MD-FILLED-BUTTON',
  'MD-TONAL-BUTTON',
  'MD-OUTLINED-BUTTON',
  'MD-TEXT-BUTTON',
  'MAT-ICON',
  'H1',
  'H2',
  'H3',
  'H4',
]);

function shouldKeepVerbatimText(parentEl) {
  let cur = parentEl;
  let depth = 0;
  while (cur && depth < 5) {
    const tag = String(cur.tagName || '').toUpperCase();
    if (ACTION_OR_HEADER_TAGS.has(tag)) return true;
    const role = cur.getAttribute?.('role');
    if (role === 'button' || role === 'heading') return true;
    cur = cur.parentElement || cur.parentNode || cur.host || null;
    depth += 1;
  }
  return false;
}

export function sanitizeDomNodeToFixture(node) {
  if (!node) return null;
  if (node.nodeType === 3) {
    const raw = String(node.textContent ?? '');
    if (!raw.trim()) return null;
    const keep = shouldKeepVerbatimText(node.parentElement || node.parentNode);
    return { type: 'text', value: keep ? raw.trim() : '[REDACTED_PROSE]' };
  }
  if (node.nodeType !== 1) return null;

  const tag = String(node.tagName || 'div').toLowerCase();
  if (tag === 'gwap-hud' || node.id === 'gwap-hud-host') return null;

  const attrs = {};
  if (typeof node.getAttributeNames === 'function') {
    for (const name of node.getAttributeNames()) {
      if (PRESERVED_ATTRS.has(name)) {
        attrs[name] = node.getAttribute(name);
      }
    }
  } else if (node.attributes && typeof node.attributes === 'object') {
    for (const [k, v] of Object.entries(node.attributes)) {
      if (PRESERVED_ATTRS.has(k)) attrs[k] = String(v);
    }
  }

  const out = { tag };
  if (Object.keys(attrs).length > 0) out.attrs = attrs;

  if (node.shadowRoot) {
    const shadowChildren = [];
    for (const sc of Array.from(node.shadowRoot.childNodes || [])) {
      const serialized = sanitizeDomNodeToFixture(sc);
      if (serialized) shadowChildren.push(serialized);
    }
    out.shadow = shadowChildren;
  }

  const children = [];
  for (const child of Array.from(node.childNodes || [])) {
    const serialized = sanitizeDomNodeToFixture(child);
    if (serialized) children.push(serialized);
  }
  if (children.length > 0) out.children = children;
  return out;
}

export function hydrateFixtureToMockDom(doc, spec) {
  if (!spec) return null;
  if (spec.type === 'text') {
    return doc.createTextNode(spec.value ?? '');
  }
  const el = doc.createElement(spec.tag || 'div', spec.attrs || {});
  if (spec.attrs && typeof spec.attrs === 'object') {
    for (const [k, v] of Object.entries(spec.attrs)) {
      el.setAttribute(k, v);
      if (k === 'disabled' && v !== null && v !== 'false') {
        el.disabled = true;
      }
    }
  }
  if (Array.isArray(spec.shadow)) {
    const sr = el.attachShadow({ mode: 'open' });
    for (const sc of spec.shadow) {
      const childNode = hydrateFixtureToMockDom(doc, sc);
      if (childNode) sr.appendChild(childNode);
    }
  }
  if (Array.isArray(spec.children)) {
    for (const childSpec of spec.children) {
      const childNode = hydrateFixtureToMockDom(doc, childSpec);
      if (childNode) el.appendChild(childNode);
    }
  }
  return el;
}

export const DEVTOOLS_CAPTURE_SNIPPET = `(() => {
  const KEEP = new Set(['id','class','role','type','disabled','hidden','inert','contenteditable','aria-label','aria-disabled','aria-hidden','aria-modal','data-test-id','data-card-style','data-compact','slot']);
  const VERBATIM = new Set(['BUTTON','MD-FILLED-BUTTON','MD-TONAL-BUTTON','MD-OUTLINED-BUTTON','MD-TEXT-BUTTON','MAT-ICON','H1','H2','H3','H4']);
  const keepText = (el) => { let c = el, d = 0; while (c && d++ < 5) { if (VERBATIM.has(c.tagName) || c.getAttribute?.('role') === 'button') return true; c = c.parentElement || c.getRootNode?.()?.host; } return false; };
  const walk = (n) => {
    if (!n) return null;
    if (n.nodeType === 3) return n.textContent.trim() ? { type: 'text', value: keepText(n.parentElement) ? n.textContent.trim() : '[REDACTED_PROSE]' } : null;
    if (n.nodeType !== 1 || n.id === 'gwap-hud-host') return null;
    const o = { tag: n.tagName.toLowerCase() }, a = {};
    for (const k of n.getAttributeNames()) if (KEEP.has(k)) a[k] = n.getAttribute(k);
    if (Object.keys(a).length) o.attrs = a;
    if (n.shadowRoot) o.shadow = [...n.shadowRoot.childNodes].map(walk).filter(Boolean);
    const ch = [...n.childNodes].map(walk).filter(Boolean);
    if (ch.length) o.children = ch;
    return o;
  };
  const root = document.querySelector('[data-test-id="confirmation-action-card"], mat-card, [role="dialog"]') || document.querySelector('main') || document.body;
  const json = JSON.stringify({ routePath: location.pathname, capturedAt: new Date().toISOString().slice(0, 10), tree: walk(root) }, null, 2);
  copy(json);
  console.log('[GWAP] Sanitized DOM fixture copied to clipboard (' + json.length + ' chars)');
})();`;

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  console.log('// Paste into Chrome DevTools Console on gemini.google.com to copy a sanitized DOM fixture:\n');
  console.log(DEVTOOLS_CAPTURE_SNIPPET);
}
