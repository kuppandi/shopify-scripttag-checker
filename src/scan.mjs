// /api/scan: the public ScriptTag Checker. Fetches one public storefront homepage server-side
// and lists the scripts Shopify still injects through ScriptTags (the asyncLoad loader).
// Guardrails: http/https only, public hostnames only (no IPs, localhost, internal names, ports),
// <=3 redirects re-validated per hop, 5s timeout, reads at most 1 MB (stops at </body>),
// same-origin POST only, 5 req/min/IP, successful results cached per scheme+hostname for 10 minutes.
// Our code stores nothing else about the visitor or what they enter. Cloudflare keeps its standard
// request logs (Workers observability is on) under its own policy.
import { extractAppBlocks, extractDomain, findAsyncLoad, isShopifyHtml, matchHostToBlocks } from './scripttag-core.mjs';

export const LIMITS = { timeoutMs: 5000, maxBytes: 1024 * 1024, maxRedirects: 3, cacheSeconds: 600, maxUrls: 100 };
const UA = 'Mozilla/5.0 (compatible; ShearpinScriptTagChecker/1.0; +https://shearpin.dev/scripttag-checker)';
const REDIRECT_CODES = new Set([301, 302, 303, 307, 308]);
// Reserved / internal names (RFC 6761, RFC 8375, common LAN suffixes) plus wildcard-DNS services
// that resolve any name to a chosen IP, and our own zone (no self-fetch loops).
const BLOCKED_SUFFIXES = [
  'localhost', 'local', 'localdomain', 'internal', 'intranet', 'lan', 'home', 'corp', 'private', 'arpa',
  'test', 'example', 'invalid', 'onion', 'nip.io', 'sslip.io', 'xip.io', 'localtest.me', 'lvh.me',
  'traefik.me', 'shearpin.dev', 'workers.dev'
];
const OTHER_SCHEME = /^(?:file|data|javascript|vbscript|mailto|ftp|blob|about|ws|wss|gopher|chrome|view-source):/i;

export class ScanError extends Error {
  constructor(code, message, status = 422) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

const fail = (error, message) => ({ ok: false, error, message });

/** Validates a visitor-supplied (or redirect-supplied) URL. Returns { ok, url } or { ok:false, error, message }. */
export function validateTarget(raw) {
  if (typeof raw !== 'string') return fail('url', 'Enter a store URL.');
  let input = raw.trim();
  if (!input) return fail('url', 'Enter a store URL.');
  if (input.length > 2048) return fail('url', 'That URL is too long.');
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(input) && !OTHER_SCHEME.test(input)) input = `https://${input}`;
  let url;
  try {
    url = new URL(input);
  } catch {
    return fail('url', 'That does not look like a URL.');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return fail('scheme', 'Only http and https URLs can be checked.');
  if (url.username || url.password) return fail('credentials', 'URLs with a username or password are not accepted.');
  if (url.port !== '') return fail('port', 'Only the default web ports (80 and 443) are allowed.');
  let host = url.hostname.toLowerCase();
  if (host.endsWith('.')) host = host.slice(0, -1);
  if (host.startsWith('[') || host.includes(':')) return fail('ip', 'IP addresses are not accepted. Enter the store domain.');
  const labels = host.split('.');
  if (/^\d+$/.test(labels[labels.length - 1]) || /^\d{1,3}(\.\d{1,3}){3}$/.test(host)) {
    return fail('ip', 'IP addresses are not accepted. Enter the store domain.');
  }
  if (labels.length < 2) return fail('host', 'Enter a public domain such as example.com.');
  if (host.length > 253 || !labels.every((l) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(l))) {
    return fail('host', 'That domain name is not valid.');
  }
  if (!/^(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/.test(labels[labels.length - 1])) return fail('host', 'That domain name is not valid.');
  if (BLOCKED_SUFFIXES.some((s) => host === s || host.endsWith(`.${s}`))) {
    return fail('host', 'Internal, local and reserved names are not accepted.');
  }
  url.hostname = host;
  return { ok: true, url };
}

/** The checker always reads the site's homepage, whatever path was entered. */
export function homepageOf(url) {
  return new URL(`${url.protocol}//${url.hostname}/`);
}

/**
 * Reads the page up to </body> (app embeds render near the end of <body>) or maxBytes, whichever first.
 * Returns { text, truncated, headComplete }: truncated = stopped at maxBytes before the page ended.
 */
async function readPage(res, maxBytes) {
  if (!res.body) return { text: '', truncated: false, headComplete: false };
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const pieces = [];
  let tail = '';
  let bytes = 0;
  let finished = false;
  let headComplete = false;
  const has = (s, tag) => s.indexOf(`</${tag}`) !== -1 || s.indexOf(`</${tag.toUpperCase()}`) !== -1;
  try {
    while (bytes < maxBytes) {
      const { done, value } = await reader.read();
      if (done) {
        finished = true;
        break;
      }
      const chunk = value.byteLength > maxBytes - bytes ? value.subarray(0, maxBytes - bytes) : value;
      bytes += chunk.byteLength;
      const piece = decoder.decode(chunk, { stream: true });
      pieces.push(piece);
      // Search only the new piece plus a 6-char overlap: never re-scan (or flatten) the whole page.
      const window = tail + piece;
      tail = window.slice(-6);
      if (!headComplete && has(window, 'head')) headComplete = true;
      if (has(window, 'body')) {
        finished = true;
        break;
      }
    }
  } finally {
    reader.cancel().catch(() => {});
  }
  return { text: pieces.join(''), truncated: !finished, headComplete: headComplete || finished };
}

/** GETs the homepage with manual redirects (each hop re-validated), a hard timeout and a byte cap. */
export async function fetchHomepage(start, { fetchImpl = fetch, timeoutMs = LIMITS.timeoutMs, maxBytes = LIMITS.maxBytes, maxRedirects = LIMITS.maxRedirects } = {}) {
  const signal = AbortSignal.timeout(timeoutMs);
  let current = start;
  for (let hop = 0; ; hop += 1) {
    const res = await fetchImpl(current.href, {
      method: 'GET',
      redirect: 'manual',
      signal,
      headers: { 'user-agent': UA, accept: 'text/html,application/xhtml+xml' }
    });
    if (REDIRECT_CODES.has(res.status)) {
      const location = res.headers.get('location');
      if (res.body) res.body.cancel().catch(() => {});
      if (!location) throw new ScanError('redirect', 'The site sent a redirect without a destination.', 502);
      if (hop >= maxRedirects) throw new ScanError('redirects', `The site redirected more than ${maxRedirects} times.`, 502);
      let next;
      try {
        next = new URL(location, current);
      } catch {
        throw new ScanError('redirect', 'The site redirected to an invalid URL.', 502);
      }
      const v = validateTarget(next.href);
      if (!v.ok) throw new ScanError('redirect_blocked', `The site redirected somewhere we do not fetch (${v.error}).`, 502);
      current = v.url;
      continue;
    }
    const { text, truncated, headComplete } = await readPage(res, maxBytes);
    return { finalUrl: current.href, status: res.status, html: text, truncated, headComplete };
  }
}

/** Turns fetched HTML into the public JSON answer. */
export function buildResult(host, page, now = new Date()) {
  const ok2xx = page.status >= 200 && page.status < 300;
  const isShopify = isShopifyHtml(page.html);
  const truncated = Boolean(page.truncated);
  const headComplete = page.headComplete !== undefined ? Boolean(page.headComplete) : !truncated;
  // Only parse Shopify pages: no CPU spent on anything else.
  const { loaderFound, urls: found } = isShopify ? findAsyncLoad(page.html) : { loaderFound: false, urls: [] };
  const blocks = isShopify ? extractAppBlocks(page.html) : [];
  const urls = found.slice(0, LIMITS.maxUrls);
  const groups = new Map();
  for (const u of urls) {
    const h = extractDomain(u);
    if (!groups.has(h)) groups.set(h, []);
    groups.get(h).push(u);
  }
  const hosts = [...groups.entries()].map(([name, list]) => ({ host: name, urls: list, ...matchHostToBlocks(name, blocks) }));
  const count = isShopify ? urls.length : 0;
  const covered = hosts.filter((h) => h.verdict === 'embed-on').length;
  const action = hosts.filter((h) => h.verdict === 'no-embed').length;
  const guidance = [];
  if (!isShopify) {
    guidance.push(
      ok2xx
        ? 'We did not find Shopify storefront code on this homepage. If the site is not a Shopify Online Store, ScriptTags do not apply.'
        : `The site answered HTTP ${page.status}, so we could not read a Shopify storefront. Some stores block automated checks; ask for a free Risk Check instead.`
    );
  } else if (!loaderFound) {
    guidance.push(
      !headComplete
        ? "We found no ScriptTag loader in the first 1 MB of this homepage. The page is unusually large, so we stopped reading before the end of its <head>; this is not an all-clear."
        : 'We found no ScriptTag loader on this homepage. That usually means no ScriptTags run here, but other pages can differ and we only read the homepage.'
    );
  } else if (count === 0) {
    guidance.push('The ScriptTag loader on this homepage lists no scripts today. Other pages can differ, and apps can still be mid-migration.');
  } else {
    guidance.push(`${count} script${count === 1 ? '' : 's'} on this store still load${count === 1 ? 's' : ''} through ScriptTags. Shopify stops running ScriptTags on storefronts on March 1, 2027.`);
    if (covered) guidance.push(`${covered} of ${hosts.length} script host${hosts.length === 1 ? '' : 's'}: an app block on this homepage comes from the same vendor, so the app embed looks switched on and the ScriptTag is probably a leftover.`);
    if (action) guidance.push(`${action} of ${hosts.length}: no app block on this homepage references the host. Switch on the app's embed (theme editor → App embeds) before March 1, 2027, or ask the vendor.`);
    guidance.push("App scripts: the app's developer ships an app embed; the merchant then switches it on in the theme editor.");
    guidance.push("Scripts the store added itself (custom apps, agencies): moving them into the theme is the store's own job.");
    guidance.push('A ScriptTag still loading does not prove the app has no app embed ready. Ask each vendor.');
  }
  return {
    ok: true,
    host,
    checkedUrl: page.finalUrl,
    httpStatus: page.status,
    isShopify,
    loaderFound,
    headComplete,
    truncated,
    bodyComplete: !truncated,
    appBlocks: blocks.slice(0, 100).map((b) => ({ handle: b.handle, block: b.block })),
    scriptTagCount: count,
    hosts: isShopify ? hosts : [],
    guidance,
    deadline: '2027-03-01',
    checkedAt: now.toISOString()
  };
}

const json = (obj, status = 200, extra = {}) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...extra }
  });

/** Worker handler for POST /api/scan  body: {"url":"store.com"} */
export async function handleScan(request, env, ctx, deps = {}) {
  const fetchImpl = deps.fetchImpl || fetch;
  const cache = 'cache' in deps ? deps.cache : typeof caches !== 'undefined' ? caches.default : null;
  if (request.method !== 'POST') return json({ ok: false, error: 'method' }, 405, { allow: 'POST' });
  const self = new URL(request.url).origin;
  const site = request.headers.get('sec-fetch-site');
  if (request.headers.get('origin') !== self || (site && site !== 'same-origin')) return json({ ok: false, error: 'origin' }, 403);
  let body;
  try {
    const text = await request.text();
    if (text.length > 4096) return json({ ok: false, error: 'size' }, 413);
    body = JSON.parse(text);
  } catch {
    return json({ ok: false, error: 'json', message: 'Send JSON: {"url":"store.com"}.' }, 400);
  }
  const v = validateTarget(body && body.url);
  if (!v.ok) return json(v, 400);
  const target = homepageOf(v.url);

  const cacheKey = new Request(`${self}/__cache/scan/v2/${target.protocol.slice(0, -1)}/${target.hostname}`);
  if (cache) {
    const hit = await cache.match(cacheKey);
    if (hit) return json({ ...(await hit.json()), cached: true });
  }
  if (!env.SCAN_LIMITER) return json({ ok: false, error: 'unavailable' }, 503);
  const { success } = await env.SCAN_LIMITER.limit({ key: request.headers.get('cf-connecting-ip') || 'unknown' });
  if (!success) return json({ ok: false, error: 'rate', message: 'Too many checks from your network. Try again in a minute.' }, 429);

  let page;
  try {
    page = await fetchHomepage(target, { fetchImpl });
  } catch (err) {
    if (err instanceof ScanError) return json({ ok: false, error: err.code, message: err.message }, err.status);
    const timeout = err && (err.name === 'TimeoutError' || err.name === 'AbortError');
    return timeout
      ? json({ ok: false, error: 'timeout', message: 'The store took longer than 5 seconds to answer.' }, 504)
      : json({ ok: false, error: 'fetch', message: 'We could not reach that site.' }, 502);
  }
  const result = buildResult(target.hostname, page);
  // Cache only real answers; a 4xx/5xx (bot wall, outage) should be retried, not pinned for 10 minutes.
  if (cache && page.status >= 200 && page.status < 300) {
    const put = cache.put(
      cacheKey,
      new Response(JSON.stringify(result), { headers: { 'content-type': 'application/json', 'cache-control': `public, max-age=${LIMITS.cacheSeconds}` } })
    );
    if (ctx && ctx.waitUntil) ctx.waitUntil(put);
    else await put;
  }
  return json({ ...result, cached: false });
}
