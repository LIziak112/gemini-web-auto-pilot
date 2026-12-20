import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const DOCS_DIR = path.join(ROOT_DIR, 'docs');

const BASE_URL = 'https://liziak112.github.io/gemini-web-auto-pilot/';
const ZH_URL = 'https://liziak112.github.io/gemini-web-auto-pilot/zh/';
const OG_IMAGE_URL = 'https://liziak112.github.io/gemini-web-auto-pilot/og-preview.png';

function extractJsonLd(html) {
  const match = html.match(/<script\s+type="application\/ld\+json">([\s\S]*?)<\/script>/i);
  assert.ok(match, 'Page must contain an application/ld+json script block');
  return JSON.parse(match[1]);
}

test('GitHub Pages SEO Gate: bilingual landing pages carry valid SoftwareApplication + FAQPage JSON-LD, OpenGraph, hreflang, sitemap.xml, robots.txt, and .nojekyll', () => {
  assert.ok(fs.existsSync(path.join(DOCS_DIR, '.nojekyll')), 'docs/.nojekyll must exist');
  assert.ok(fs.existsSync(path.join(DOCS_DIR, 'styles.css')), 'docs/styles.css must exist');
  assert.ok(fs.existsSync(path.join(DOCS_DIR, 'og-preview.png')), 'docs/og-preview.png must exist');
  assert.ok(fs.existsSync(path.join(DOCS_DIR, 'icon-128.png')), 'docs/icon-128.png must exist');

  // Verify OG preview PNG exact 1200x630 dimensions
  const ogBuf = fs.readFileSync(path.join(DOCS_DIR, 'og-preview.png'));
  assert.equal(ogBuf.readUInt32BE(16), 1200, 'og-preview.png width must be 1200px');
  assert.equal(ogBuf.readUInt32BE(20), 630, 'og-preview.png height must be 630px');

  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'manifest.json'), 'utf8'));

  for (const page of [
    { rel: 'index.html', lang: 'en', canonical: BASE_URL },
    { rel: 'zh/index.html', lang: 'zh-CN', canonical: ZH_URL },
  ]) {
    const html = fs.readFileSync(path.join(DOCS_DIR, page.rel), 'utf8');
    assert.match(html, new RegExp(`<html\\s+lang="${page.lang}"`), `${page.rel} must declare lang="${page.lang}"`);
    assert.ok(html.includes(`<link rel="canonical" href="${page.canonical}"`), `${page.rel} canonical mismatch`);
    assert.ok(html.includes(`hreflang="en" href="${BASE_URL}"`), `${page.rel} missing en hreflang`);
    assert.ok(html.includes(`hreflang="zh-CN" href="${ZH_URL}"`), `${page.rel} missing zh-CN hreflang`);
    assert.ok(html.includes(`hreflang="x-default" href="${BASE_URL}"`), `${page.rel} missing x-default hreflang`);

    // OpenGraph & Twitter Card checks
    assert.ok(html.includes(`property="og:url" content="${page.canonical}"`), `${page.rel} og:url mismatch`);
    assert.ok(html.includes(`property="og:image" content="${OG_IMAGE_URL}"`), `${page.rel} og:image mismatch`);
    assert.ok(html.includes('name="twitter:card" content="summary_large_image"'), `${page.rel} missing twitter:card`);
    assert.doesNotMatch(html, /fonts\.googleapis\.com|cdn\.jsdelivr\.net|unpkg\.com/, `${page.rel} must remain zero-CDN`);

    // JSON-LD schema validation
    const ld = extractJsonLd(html);
    assert.equal(ld['@context'], 'https://schema.org');
    assert.ok(Array.isArray(ld['@graph']), `${page.rel} JSON-LD must use @graph`);

    const app = ld['@graph'].find((n) => n['@type'] === 'SoftwareApplication');
    assert.ok(app, `${page.rel} missing SoftwareApplication schema`);
    assert.equal(app.name, 'Gemini Web Auto-Pilot');
    assert.equal(app.applicationCategory, 'BrowserApplication');
    assert.equal(app.softwareVersion, manifest.version, 'JSON-LD softwareVersion must stay synced with manifest.json');
    assert.equal(app.license, 'https://opensource.org/licenses/MIT');
    assert.equal(app.isAccessibleForFree, true);
    assert.equal(app.offers?.price, '0');
    assert.equal(app.codeRepository, 'https://github.com/LIziak112/gemini-web-auto-pilot');
    assert.equal(app.url, page.canonical);

    const faq = ld['@graph'].find((n) => n['@type'] === 'FAQPage');
    assert.ok(faq && Array.isArray(faq.mainEntity) && faq.mainEntity.length >= 4, `${page.rel} missing FAQPage entities`);
  }

  // Verify sitemap.xml & robots.txt
  const sitemap = fs.readFileSync(path.join(DOCS_DIR, 'sitemap.xml'), 'utf8');
  assert.ok(sitemap.includes(`<loc>${BASE_URL}</loc>`), 'sitemap.xml must list EN root URL');
  assert.ok(sitemap.includes(`<loc>${ZH_URL}</loc>`), 'sitemap.xml must list ZH URL');
  assert.ok(sitemap.includes('xmlns:xhtml="http://www.w3.org/1999/xhtml"'), 'sitemap.xml must declare xhtml namespace');

  const robots = fs.readFileSync(path.join(DOCS_DIR, 'robots.txt'), 'utf8');
  assert.ok(robots.includes(`Sitemap: ${BASE_URL}sitemap.xml`), 'robots.txt must reference sitemap.xml');
});
