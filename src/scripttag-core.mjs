/**
 * Shopify ScriptTag parsing shared by the CLI scanner (scripts/scan-shopify-scripttags.mjs)
 * and the shearpin.dev edge checker (deploy/scan.mjs). Pure functions: no Node or Workers APIs.
 */

// Hard bounds so a crafted page cannot burn CPU: we look at no more than MAX_LOADERS occurrences of
// "asyncLoad", search for `urls = [` only in the next LOADER_WINDOW chars, and accept an array of at
// most MAX_ARRAY chars. Every scan below is a bounded indexOf or a linear regex on a bounded slice.
export const PARSE_LIMITS = { maxLoaders: 5, loaderWindow: 4000, maxArray: 64 * 1024, maxUrls: 200 };

/** Keeps only real http(s) URLs with no whitespace, normalized through the URL parser. */
export function cleanScriptUrl(entry) {
  if (typeof entry !== 'string') return null;
  let raw = entry.trim();
  if (!raw || raw.length > 2048 || /\s/.test(raw)) return null;
  if (raw.startsWith('//')) raw = `https:${raw}`;
  if (!/^https?:\/\//i.test(raw)) return null;
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    return u.href;
  } catch {
    return null;
  }
}

/** Returns the `[...]` literal that follows `urls =` inside one asyncLoad region, or null. */
function arrayAfter(html, at) {
  const window = html.slice(at, at + PARSE_LIMITS.loaderWindow);
  const m = /\burls\s*=\s*\[/.exec(window);
  if (!m) return null;
  const open = at + m.index + m[0].length - 1;
  const limit = Math.min(html.length, open + PARSE_LIMITS.maxArray);
  let close = html.indexOf(']', open);
  while (close !== -1 && close < limit) {
    let j = close + 1;
    while (j < limit && /\s/.test(html[j])) j += 1;
    if (html[j] === ';') return html.slice(open, close + 1);
    close = html.indexOf(']', close + 1);
  }
  return null;
}

function parseArrayLiteral(arrayLiteral) {
  const out = [];
  const push = (raw) => {
    const u = cleanScriptUrl(raw);
    if (u && !out.includes(u) && out.length < PARSE_LIMITS.maxUrls) out.push(u);
  };
  let parsed = null;
  try {
    const jsonReady = arrayLiteral.replace(/'([^'\\]*(?:\\.[^'\\]*)*)'/g, (_, inner) => `"${inner.replace(/"/g, '\\"')}"`);
    const arr = JSON.parse(jsonReady);
    if (Array.isArray(arr)) parsed = arr;
  } catch {
    parsed = null;
  }
  if (parsed) {
    parsed.forEach(push);
    return out;
  }
  const strRe = /(["'])((?:https?:)?(?:\\?\/){2}[^"'\\]*(?:\\.[^"'\\]*)*)\1/gi;
  let match;
  while ((match = strRe.exec(arrayLiteral)) !== null) {
    push(
      match[2]
        .replace(/\\\//g, '/')
        .replace(/\\u0026/gi, '&')
        .replace(/\\u003d/gi, '=')
        .replace(/\\u003f/gi, '?')
    );
  }
  return out;
}

/**
 * Finds Shopify's `asyncLoad` ScriptTag loader and its `urls` array.
 * loaderFound=false means no loader with a readable urls array was found on the page.
 */
export function findAsyncLoad(html) {
  if (typeof html !== 'string' || !html) return { loaderFound: false, urls: [] };
  let from = 0;
  for (let n = 0; n < PARSE_LIMITS.maxLoaders; n += 1) {
    const at = html.indexOf('asyncLoad', from);
    if (at === -1) break;
    const literal = arrayAfter(html, at);
    if (literal !== null) return { loaderFound: true, urls: parseArrayLiteral(literal) };
    from = at + 9;
  }
  return { loaderFound: false, urls: [] };
}

/** Extracts `asyncLoad` script URLs from storefront HTML (unescapes JSON `\/` and `\u0026`). */
export function extractAsyncLoadUrls(html) {
  return findAsyncLoad(html).urls;
}

export function isShopifyHtml(html) {
  if (typeof html !== 'string' || !html) return false;
  return /cdn\.shopify\.com|myshopify\.com|Shopify\.shop\s*=|shopify-digital-wallet|content_for_header/i.test(html);
}

export function extractDomain(urlStr) {
  try {
    const u = new URL(urlStr);
    const host = u.hostname.replace(/^www\./i, '');
    // Shopify serves many ScriptTags as cdn.shopify.com/proxy/<hash>/<origin-host>/<path>:
    // credit the origin host (the app), not Shopify's CDN.
    const proxied = host === 'cdn.shopify.com' ? /^\/proxy\/[^/]+\/([^/]+)\//.exec(u.pathname) : null;
    return proxied ? proxied[1].replace(/^www\./i, '').toLowerCase() : host;
  } catch {
    return 'unknown';
  }
}

export function analyzeStoreHtml(url, html, { httpStatus = 200 } = {}) {
  const shopify = isShopifyHtml(html);
  const scriptUrls = extractAsyncLoadUrls(html);
  const domains = Array.from(new Set(scriptUrls.map(extractDomain)));
  return {
    url,
    httpStatus,
    isShopify: shopify,
    scriptTagCount: scriptUrls.length,
    atRiskMar1_2027: shopify && scriptUrls.length > 0,
    scriptDomains: domains,
    scriptUrls
  };
}

// ---------------------------------------------------------------------------------------------
// App blocks / app embeds. Shopify marks each active theme app extension block in the storefront
// HTML as <!-- BEGIN app block: shopify://apps/<handle>/blocks/<block>/<uuid> --> ... <!-- END app block -->.
// Same detection as scripts/scan-embed-state.mjs (a block for the app, or a block whose body loads the
// vendor's host), rewritten with indexOf scans only: linear in page size, no backtracking regex.
export const BLOCK_LIMITS = { maxBlocks: 150, maxMarkers: 300, maxBody: 30000, hostsPerBlock: 20 };
const BLOCK_MARK = 'BEGIN app block: shopify://apps/';
const END_MARK = 'END app block';
const HANDLE_RE = /^[a-z0-9][a-z0-9_-]{0,99}$/;
const NAME_RE = /^[A-Za-z0-9_-]{1,100}$/;
const HOST_CHAR = /[a-z0-9.-]/;

function hostsIn(body) {
  const hosts = [];
  for (const sep of ['//', '\\/\\/']) {
    let i = body.indexOf(sep);
    while (i !== -1 && hosts.length < BLOCK_LIMITS.hostsPerBlock) {
      let j = i + sep.length;
      const stop = Math.min(body.length, j + 253);
      while (j < stop && HOST_CHAR.test(body[j].toLowerCase())) j += 1;
      const host = body.slice(i + sep.length, j).toLowerCase().replace(/^www\./, '').replace(/\.$/, '');
      if (/^[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/.test(host) && !hosts.includes(host)) hosts.push(host);
      i = body.indexOf(sep, j);
    }
  }
  return hosts;
}

/** Active app blocks/embeds in the page: [{ handle, block, hosts }], de-duplicated by handle/block. */
export function extractAppBlocks(html) {
  const out = [];
  if (typeof html !== 'string' || !html) return out;
  const seen = new Set();
  let i = html.indexOf(BLOCK_MARK);
  let endPos = -2; // cached position of the next END marker (-1 = none left in the page)
  // Both the blocks kept and the markers examined are capped, so duplicates cannot stretch the loop.
  for (let markers = 0; i !== -1 && out.length < BLOCK_LIMITS.maxBlocks && markers < BLOCK_LIMITS.maxMarkers; markers += 1) {
    const start = i + BLOCK_MARK.length;
    const close = html.indexOf('-->', start);
    const next = html.indexOf(BLOCK_MARK, start);
    if (close === -1 || close - start > 400 || (next !== -1 && next < close)) {
      i = next;
      continue;
    }
    const parts = html.slice(start, close).trim().split('/');
    const handle = parts[0];
    const block = parts[1] === 'blocks' ? parts[2] : '';
    if (HANDLE_RE.test(handle) && NAME_RE.test(block || 'x')) {
      // Body = up to the END marker, the next BEGIN marker, or maxBody chars, whichever comes first:
      // bodies never overlap, so total work stays linear in the page size.
      if (endPos !== -1 && endPos < close) endPos = html.indexOf(END_MARK, close);
      let end = endPos === -1 ? html.length : endPos;
      if (next !== -1 && next < end) end = next;
      end = Math.min(end, close + 3 + BLOCK_LIMITS.maxBody);
      const key = `${handle}/${block}`;
      const hosts = hostsIn(html.slice(close + 3, end));
      const prev = out.find((b) => `${b.handle}/${b.block}` === key);
      if (prev) {
        for (const h of hosts) if (!prev.hosts.includes(h) && prev.hosts.length < BLOCK_LIMITS.hostsPerBlock) prev.hosts.push(h);
      } else if (!seen.has(key)) {
        seen.add(key);
        out.push({ handle, block, hosts });
      }
    }
    i = next;
  }
  return out;
}

// Hosting platforms where the domain says nothing about the vendor: only an exact host match counts.
const PLATFORM = /(^|\.)(shopify\.com|myshopify\.com|shopifycdn\.com|cloudfront\.net|amazonaws\.com|azureedge\.net|azurewebsites\.net|azurefd\.net|windows\.net|herokuapp\.com|kxcdn\.com|b-cdn\.net|web\.app|firebaseapp\.com|appspot\.com|googleapis\.com|gstatic\.com|netlify\.app|vercel\.app|pages\.dev|workers\.dev|r2\.dev|github\.io|jsdelivr\.net|unpkg\.com|fastly\.net|akamaized\.net|cloudflare\.com|digitaloceanspaces\.com|onrender\.com|fly\.dev)$/;
const CC_SLD = /^(?:co|com|net|org|gov|edu|ac|ne|or|go|gob|nic)\.[a-z]{2}$/;
const NAME_STOP = new Set(['shopify', 'apps', 'app', 'cdn', 'static', 'assets', 'widget', 'widgets', 'cloud', 'script', 'scripts', 'store', 'shop', 'online', 'api']);

/** The part of a host that identifies the vendor: example.co.uk for cdn.example.co.uk; the full host on platforms. */
export function vendorDomain(host) {
  const h = String(host || '').toLowerCase().replace(/^www\./, '');
  if (PLATFORM.test(h)) return h;
  const p = h.split('.');
  if (p.length <= 2) return h;
  const last2 = p.slice(-2).join('.');
  return CC_SLD.test(last2) && p.length >= 3 ? p.slice(-3).join('.') : last2;
}

/**
 * Per ScriptTag host: is an app block on this page from the same vendor?
 *   embed-on   a block loads the same vendor domain (matchedBy "host"), or a block handle contains the
 *              vendor's name (matchedBy "name", weaker)
 *   no-embed   no block on this page references the host
 *   unknown    the host cannot be tied to a vendor (unproxied cdn.shopify.com files)
 */
export function matchHostToBlocks(host, blocks) {
  // Unproxied Shopify CDN files and path-style S3 endpoints name no vendor in the host.
  if (host === 'cdn.shopify.com' || host === 'unknown' || /^s3([.-][a-z0-9-]+)?\.amazonaws\.com$/.test(host)) {
    return { verdict: 'unknown', matchedBy: null, handles: [] };
  }
  const vd = vendorDomain(host);
  const byHost = blocks.filter((b) => b.hosts.some((bh) => bh === host || vendorDomain(bh) === vd));
  if (byHost.length) return { verdict: 'embed-on', matchedBy: 'host', handles: [...new Set(byHost.map((b) => b.handle))] };
  if (!PLATFORM.test(host)) {
    const name = vd.split('.')[0].replace(/[^a-z0-9]/g, '');
    if (name.length >= 4 && !NAME_STOP.has(name)) {
      const byName = blocks.filter((b) => b.handle.replace(/[^a-z0-9]/g, '').includes(name));
      if (byName.length) return { verdict: 'embed-on', matchedBy: 'name', handles: [...new Set(byName.map((b) => b.handle))] };
    }
  }
  return { verdict: 'no-embed', matchedBy: null, handles: [] };
}
