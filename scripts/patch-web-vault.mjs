// Build-time patch for the bundled web vault (run at author time, the
// patched file is committed; re-run after upgrading the web vault).
//
// What it patches: the web vault refuses every http:// API call unless
// PlatformUtilsService.isDev() is true ("Insecure URL not allowed. All URLs
// must use HTTPS."). isDev() is hardcoded `return!1` in the bundle, and on
// Dopame the page origin is http://acde.local, so without this patch the
// vault cannot talk to its own backend at all.
//
// What it does NOT do: it does not flip isDev() itself. isDev() also gates
// other behaviour (dev logging, the default vault-timeout of 15 minutes vs
// Never), so only the four HTTPS guards that throw are neutralised, by
// replacing `&&!this.platformUtilsService.isDev())throw new xn` with
// `&&!1)throw new xn` (the condition can never be true, the throw becomes
// dead code, everything else in the bundle is byte-identical).
//
// The four sites (all in public/web-vault/app/main.*.js):
//   1. ApiService.fetch — every API call (the registration blocker).
//   2. SignalR hub connect — live sync / notifications.
//   3. Attachment upload.
//   4. Anonymous notifications hub.
//
// Idempotent: running it twice changes nothing the second time. It verifies
// the replacement count (exactly 4) and exits non-zero otherwise, so a
// web-vault upgrade that changes the minified text fails loudly instead of
// silently shipping an unpatched bundle.
//
// Usage: bun scripts/patch-web-vault.mjs
import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const APP_DIR = join(fileURLToPath(new URL(import.meta.url)), '..', '..', 'public', 'web-vault', 'app');
const FROM = '&&!this.platformUtilsService.isDev())throw new xn';
const TO = '&&!1)throw new xn';
const EXPECTED = 4;

const main = readdirSync(APP_DIR).find((f) => /^main\..*\.js$/.test(f));
if (!main) {
  console.error('patch-web-vault: no main.*.js found in ' + APP_DIR);
  process.exit(1);
}
const path = join(APP_DIR, main);
const src = readFileSync(path, 'utf8');
const already = src.split(TO).length - 1;
const found = src.split(FROM).length - 1;
if (found === 0 && already === EXPECTED) {
  console.log(`patch-web-vault: ${main} already patched (${already} sites), nothing to do`);
  process.exit(0);
}
if (found !== EXPECTED) {
  console.error(`patch-web-vault: expected ${EXPECTED} HTTPS guards in ${main}, found ${found} (already patched: ${already}) — the web vault text changed, update this script`);
  process.exit(1);
}
writeFileSync(path, src.split(FROM).join(TO));
console.log(`patch-web-vault: patched ${found} HTTPS guards in ${main}`);
