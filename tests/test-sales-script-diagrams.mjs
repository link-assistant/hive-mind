#!/usr/bin/env node

/**
 * @hive-mind-test-suite default
 */

// Issue #4236: the sales-script flowchart was attached only in Russian, and the English,
// Chinese and Hindi docs embedded that Russian SVG. This test keeps one translated SVG and
// PNG per language, generated from the original layout, and checks each document embeds
// both formats in its own language.

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { SALES_SCRIPT_ASSET_DIR, SALES_SCRIPT_BOXES, SALES_SCRIPT_LANGUAGES, SALES_SCRIPT_ORIGINAL_SVG, SALES_SCRIPT_PNG_SCALE, SALES_SCRIPT_SIZE, SALES_SCRIPT_TEXT, buildSalesScriptSvg, readPngSize, salesScriptAssetName } from '../scripts/lib/sales-script-diagram.mjs';

const ORIGINAL_PNG = 'docs/case-studies/issue-4236/evidence/sales-2400.png';
const ORIGINAL_SHA256 = {
  png: '19cc04d3c6d50d6ab66944baa68f3c42646ac621d7894f13b2feacfafad0ab5b',
  svg: '1f6a7b2f30b0d566fc73333060a549f6172d5900f32baacbf42e406cc2dd797a',
};
const SUFFIX = { en: '', zh: '.zh', hi: '.hi', ru: '.ru' };
const SCRIPT_PATTERN = {
  cyrillic: /[Ѐ-ӿ]/,
  han: /[一-鿿]/,
  devanagari: /[ऀ-ॿ]/,
};
const EXPECTED_SCRIPT = { en: null, zh: 'han', hi: 'devanagari', ru: 'cyrillic' };

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`✅ ${name}`);
    passed++;
  } catch (error) {
    console.log(`❌ ${name}: ${error.message}`);
    failed++;
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

const sha256 = buffer => createHash('sha256').update(buffer).digest('hex');
const asset = (language, extension) => path.posix.join(SALES_SCRIPT_ASSET_DIR, salesScriptAssetName(language, extension));
const visibleText = svg => [...svg.matchAll(/<text[^>]*>([^<]*)<\/text>/g)].map(match => match[1]).join('\n');

test('the original attachments are preserved byte for byte', () => {
  assert(sha256(readFileSync(SALES_SCRIPT_ORIGINAL_SVG)) === ORIGINAL_SHA256.svg, `${SALES_SCRIPT_ORIGINAL_SVG} changed`);
  assert(sha256(readFileSync(ORIGINAL_PNG)) === ORIGINAL_SHA256.png, `${ORIGINAL_PNG} changed`);
});

test('the shared layout reproduces the original Russian SVG exactly', () => {
  assert(buildSalesScriptSvg('ru') === readFileSync(SALES_SCRIPT_ORIGINAL_SVG, 'utf8'), 'buildSalesScriptSvg("ru") differs from the issue attachment');
});

test('every language translates every label', () => {
  const reference = SALES_SCRIPT_TEXT.ru;
  for (const language of SALES_SCRIPT_LANGUAGES) {
    const text = SALES_SCRIPT_TEXT[language];
    assert(text, `missing ${language} strings`);
    for (const key of Object.keys(reference)) assert(text[key] !== undefined, `${language} is missing "${key}"`);
    for (const { key } of SALES_SCRIPT_BOXES) assert(text[key].length >= 1 && text[key].length <= 2, `${language} "${key}" needs one or two lines`);
    assert(text.fallbacks.length === reference.fallbacks.length, `${language} needs ${reference.fallbacks.length} fallback rows`);
  }
});

for (const language of SALES_SCRIPT_LANGUAGES) {
  test(`${language} SVG is generated from the shared layout and written in ${language}`, () => {
    const file = asset(language, 'svg');
    assert(existsSync(file), `${file} is missing; run node scripts/render-sales-script-diagrams.mjs`);
    const svg = readFileSync(file, 'utf8');
    assert(svg === buildSalesScriptSvg(language), `${file} is stale; run node scripts/render-sales-script-diagrams.mjs`);
    const text = visibleText(svg);
    if (language !== 'ru') assert(!SCRIPT_PATTERN.cyrillic.test(text), `${file} still contains Russian text`);
    const script = EXPECTED_SCRIPT[language];
    if (script) assert(SCRIPT_PATTERN[script].test(text), `${file} has no ${script} text`);
    assert(text.includes(SALES_SCRIPT_TEXT[language].title), `${file} lacks the ${language} title`);
  });
}

test('each PNG is a 2400 × 2400 render of the current SVG in its language', () => {
  const manifest = JSON.parse(readFileSync(path.join(SALES_SCRIPT_ASSET_DIR, 'manifest.json'), 'utf8'));
  const expected = SALES_SCRIPT_SIZE * SALES_SCRIPT_PNG_SCALE;
  const pngHashes = new Set();
  for (const language of SALES_SCRIPT_LANGUAGES) {
    const entry = manifest.languages?.[language];
    assert(entry, `manifest.json has no ${language} entry`);
    assert(entry.svgSha256 === sha256(readFileSync(asset(language, 'svg'))), `${language} PNG was rendered from an older SVG; rerun the render script`);
    const png = readFileSync(asset(language, 'png'));
    assert(entry.pngSha256 === sha256(png), `${asset(language, 'png')} was not produced by the render script`);
    const { width, height } = readPngSize(png);
    assert(width === expected && height === expected, `${asset(language, 'png')} is ${width} × ${height}`);
    pngHashes.add(entry.pngSha256);
  }
  assert(pngHashes.size === SALES_SCRIPT_LANGUAGES.length, 'two languages share the same PNG');
  assert(!pngHashes.has(ORIGINAL_SHA256.png), 'a language reuses the original Russian PNG');
});

const DOCUMENTS = [
  { file: language => `docs/SALES${SUFFIX[language]}.md`, prefix: 'assets/sales-script/' },
  { file: language => `docs/case-studies/issue-4236/README${SUFFIX[language]}.md`, prefix: '../../assets/sales-script/' },
];

for (const { file, prefix } of DOCUMENTS) {
  for (const language of SALES_SCRIPT_LANGUAGES) {
    test(`${file(language)} embeds the ${language} PNG and SVG`, () => {
      const markdown = readFileSync(file(language), 'utf8');
      const links = [...markdown.matchAll(/(!?)\[([^\]]*)\]\(([^)]+)\)/g)];
      const ownPng = `${prefix}${salesScriptAssetName(language, 'png')}`;
      const ownSvg = `${prefix}${salesScriptAssetName(language, 'svg')}`;
      for (const assetPath of [ownPng, ownSvg]) {
        assert(
          links.some(([, image, label, target]) => image && label.trim() && target === assetPath),
          `no image with alternative text for ${assetPath}`
        );
        assert(
          links.some(([, image, , target]) => !image && target === assetPath),
          `no download link to ${assetPath}`
        );
      }
      for (const [, image, , target] of links) {
        if (image && /evidence\/sales-(1200|2400)\./.test(target)) throw new Error(`embeds original evidence: ${target}`);
        if (/sales-script\.[a-z]+\.(svg|png)$/.test(target)) assert(target === ownPng || target === ownSvg, `unexpected diagram: ${target}`);
      }
    });
  }
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
