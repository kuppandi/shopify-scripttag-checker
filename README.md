# Shopify ScriptTag Checker (MIT)

Zero-dependency Node 20+ CLI and parser behind [shearpin.dev/scripttag-checker](https://shearpin.dev/scripttag-checker).

Shopify stops running storefront **ScriptTags on March 1, 2027** (creating/updating ended Oct 1, 2026). This tool reads a store's public homepage HTML, extracts Shopify's `asyncLoad` ScriptTag loader URLs, detects active Theme App Extension blocks (`BEGIN app block: shopify://apps/...`), and flags which ScriptTag hosts still have no matching active app embed on the homepage.

## Quick start (Node 20+, zero dependencies)

```bash
# Single store
node cli.mjs allbirds.com

# Bulk agency portfolio scan to CSV
node cli.mjs --file stores.txt --csv > report.csv

# JSON output
node cli.mjs store1.com store2.com --json

# Run offline tests
npm test
```

## What we found (Dec 2026 scan)

- **82% of 438 Shopify case-study storefronts** still load at least one ScriptTag ([full report & method](https://shearpin.dev/scripttag-report)).
- **94% of 251 checked app-store pairs** showed no active app embed switched on for that app on the homepage.

## Fetch guardrails & limits

- Public `http`/`https` hostnames only (blocks IPs, `localhost`, internal suffixes, non-default ports, credentials).
- Max 3 redirects (each hop re-validated), 5s timeout, 1 MB read cap (stops at `</body>`), bounded linear parsing (no backtracking regexes).
- **Homepage only:** an app embed can be enabled on non-homepage templates (product/cart) and not appear here. A present ScriptTag is a check pointer, not proof an app has no embed.

---

Built by [Shearpin](https://shearpin.dev/shopify-app-developers?topic=scripttags) — fixed-price Shopify & NetSuite API migrations. Hosted checker (no install): [shearpin.dev/scripttag-checker](https://shearpin.dev/scripttag-checker).
