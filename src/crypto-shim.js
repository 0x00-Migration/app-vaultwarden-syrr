// Loads the crypto shim served by the backend at /__crypto-shim.js.
//
// The shim is three plain scripts in public/vendor/ (copied into web/vendor/
// by acdev build): noble.bundle.js (pure-JS primitives from @noble/*),
// forge.min.js (node-forge, for RSA) and shim.js (the polyfill + UA fix).
// They are concatenated in that order at backend startup; the result is the
// exact script content sent to the page, injected into the web vault HTML
// before </head> by src/server.ts.
//
// If a vendor file is missing from the package (e.g. an old build), the
// backend falls back to a minimal shim that only fixes the user agent and
// warns loudly, so the page still loads instead of failing closed.

import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'

const VENDOR_FILES = ['noble.bundle.js', 'forge.min.js', 'shim.js']

// Minimal fallback: only the user-agent fix, no crypto polyfill. The vault
// will fail at the first PBKDF2/AES call, but the page itself loads and the
// console explains why.
const FALLBACK_SHIM_SOURCE = `
// vaultwarden crypto shim: FALLBACK (vendor files missing from the package).
// Only the user-agent fix is applied; crypto.subtle is NOT polyfilled.
(function () {
  try {
    if (typeof navigator !== 'undefined' && !navigator.userAgent) {
      var UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
      try { Object.defineProperty(Navigator.prototype, 'userAgent', { get: function () { return UA; }, configurable: true }); } catch (e1) {}
      try { Object.defineProperty(window.navigator, 'userAgent', { get: function () { return UA; }, configurable: true }); } catch (e2) {}
    }
  } catch (e) {}
  console.error('[vaultwarden] crypto shim vendor files missing; vault crypto is not available.');
})();
`

export function loadCryptoShimSource(webDir) {
  const parts = []
  const missing = []
  for (const file of VENDOR_FILES) {
    const path = join(webDir, 'vendor', file)
    try {
      if (existsSync(path)) parts.push(readFileSync(path, 'utf8'))
      else missing.push(file)
    } catch {
      missing.push(file)
    }
  }
  if (missing.length > 0) {
    console.error(`[vaultwarden] crypto shim vendor files missing: ${missing.join(', ')} (serving UA-only fallback)`)
    return FALLBACK_SHIM_SOURCE
  }
  const bytes = parts.reduce((n, p) => n + p.length, 0)
  console.log(`[vaultwarden] crypto shim loaded (${bytes} bytes from vendor/)`)
  return parts.join('\n;\n// ---- next vendor file ----\n')
}
