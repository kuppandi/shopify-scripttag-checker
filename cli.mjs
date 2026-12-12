#!/usr/bin/env node
/**
 * Zero-dependency Shopify ScriptTag & App Embed CLI checker (Node 20+).
 * Usage:
 *   node cli.mjs allbirds.com
 *   node cli.mjs store1.com store2.com --json
 *   node cli.mjs --file stores.txt --csv
 */
import { readFileSync } from 'node:fs';
import { buildResult, fetchHomepage, homepageOf, validateTarget } from './src/scan.mjs';

const args = process.argv.slice(2);
let asJson = false, asCsv = false, file = null;
const targets = [];

for (let i = 0; i < args.length; i += 1) {
  const a = args[i];
  if (a === '--json') asJson = true;
  else if (a === '--csv') asCsv = true;
  else if (a === '--file' && args[i + 1]) file = args[++i];
  else if (a === '-h' || a === '--help') {
    console.log('Usage: node cli.mjs <store-url...> [--file stores.txt] [--json|--csv]');
    process.exit(0);
  } else if (!a.startsWith('-')) {
    targets.push(a);
  }
}

if (file) {
  const lines = readFileSync(file, 'utf8').split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  targets.push(...lines);
}
if (!targets.length) {
  console.error('Provide at least one store URL or --file stores.txt');
  process.exit(1);
}

const csvCell = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;

async function scanOne(raw) {
  const v = validateTarget(raw);
  if (!v.ok) return { ok: false, input: raw, error: v.error, message: v.message };
  const target = homepageOf(v.url);
  try {
    const page = await fetchHomepage(target);
    return buildResult(target.hostname, page);
  } catch (err) {
    return { ok: false, input: raw, host: target.hostname, error: err.code || 'fetch', message: err.message };
  }
}

const results = [];
for (const raw of targets) results.push(await scanOne(raw));

if (asJson) {
  console.log(JSON.stringify(results.length === 1 ? results[0] : results, null, 2));
} else if (asCsv) {
  console.log('host,is_shopify,loader_found,scripttag_count,needs_embed,likely_leftover,hosts');
  for (const r of results) {
    if (!r.ok) {
      console.log([r.host || r.input, 'error', '', '', '', '', r.message].map(csvCell).join(','));
      continue;
    }
    const needs = r.hosts.filter((h) => h.verdict === 'no-embed').length;
    const on = r.hosts.filter((h) => h.verdict === 'embed-on').length;
    console.log([r.host, r.isShopify, r.loaderFound, r.scriptTagCount, needs, on, r.hosts.map((h) => h.host).join(';')].map(csvCell).join(','));
  }
} else {
  for (const r of results) {
    if (!r.ok) {
      console.log(`ERR  ${r.input}: ${r.message}`);
      continue;
    }
    console.log(`\n${r.host}  (Shopify: ${r.isShopify}, ScriptTags: ${r.scriptTagCount}, Active embeds: ${r.appBlocks.length})`);
    for (const h of r.hosts) {
      console.log(`  - ${h.host.padEnd(32)} [${h.verdict}] (${h.urls.length} script${h.urls.length === 1 ? '' : 's'})`);
    }
    if (!r.scriptTagCount && r.guidance[0]) console.log(`  ${r.guidance[0]}`);
  }
}
