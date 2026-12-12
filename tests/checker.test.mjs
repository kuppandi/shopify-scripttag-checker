import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractAppBlocks, extractDomain, findAsyncLoad, matchHostToBlocks } from '../src/scripttag-core.mjs';
import { buildResult, validateTarget } from '../src/scan.mjs';

test('parses asyncLoad ScriptTags, credits proxy origin, and matches active app blocks', () => {
  const html = `<!doctype html><html><head>
    <script>function asyncLoad(){var urls=["https:\\/\\/cdn.shopify.com\\/proxy\\/abc123\\/cdn.alpha-app.com\\/v1.js","https:\\/\\/cdn.beta-app.com\\/widget.js"];}</script>
  </head><body>
    <!-- BEGIN app block: shopify://apps/alpha-app/blocks/embed/111 -->
    <script src="https://cdn.alpha-app.com/embed.js"></script>
    <!-- END app block -->
  </body></html>`;
  const found = findAsyncLoad(html);
  assert.equal(found.loaderFound, true);
  assert.equal(found.urls.length, 2);
  assert.equal(extractDomain(found.urls[0]), 'cdn.alpha-app.com');
  const blocks = extractAppBlocks(html);
  assert.equal(blocks.length, 1);
  assert.equal(matchHostToBlocks('cdn.alpha-app.com', blocks).verdict, 'embed-on');
  assert.equal(matchHostToBlocks('cdn.beta-app.com', blocks).verdict, 'no-embed');
  const res = buildResult('demo.myshopify.com', { finalUrl: 'https://demo.myshopify.com/', status: 200, html, truncated: false, headComplete: true });
  assert.equal(res.scriptTagCount, 2);
  assert.equal(res.hosts.find((h) => h.host === 'cdn.beta-app.com').verdict, 'no-embed');
});

test('SSRF guard blocks IPs, localhost, internal suffixes, odd ports, and credentials', () => {
  for (const bad of ['http://127.0.0.1/', 'http://localhost/', 'https://store.internal/', 'https://example.com:8443/', 'https://u:p@example.com/', 'file:///etc/passwd']) {
    assert.equal(validateTarget(bad).ok, false, bad);
  }
  assert.equal(validateTarget('allbirds.com').ok, true);
});
