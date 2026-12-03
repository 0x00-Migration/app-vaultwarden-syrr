# public/vendor/

Crypto-shim vendor files. The backend (`src/server.ts`) reads these three
files from the built package (`web/vendor/`) at startup, concatenates them
in order, and serves the result as `/__crypto-shim.js`, which is injected
into the web vault HTML before `</head>`.

## Files

- `noble.bundle.js` (62 KB) — pure-JS crypto primitives from the `@noble/*`
  packages (MIT): AES-CBC/GCM (`@noble/ciphers`), PBKDF2/HKDF/HMAC/SHA
  (`@noble/hashes`), ECDH/ECDSA P-256 (`@noble/curves`). Built at author
  time from `scripts/shim-vendor-entry.js`:
  `bun build scripts/shim-vendor-entry.js --format=iife --target=browser --minify --outfile=public/vendor/noble.bundle.js`
- `forge.min.js` (294 KB) — `node-forge` 1.4.4 UMD build
  (`node_modules/node-forge/dist/forge.min.js`), license
  BSD-3-Clause OR GPL-2.0. Used for RSA operations only (RSA-OAEP,
  RSASSA-PKCS1-v1_5, RSA-PSS, SPKI/PKCS8/JWK import/export). It is NOT
  used for RSA key generation: forge's generator falls back to a pure-JS
  prime search here (no Node crypto, no `subtle.generateKey` in the
  webview) and never finished in 30 s in testing while allocating
  gigabytes. Key generation is done by `shim.js` itself with native
  `BigInt` Miller–Rabin (~0.5 s for 2048 bits), then handed to forge as
  key objects.
- `shim.js` — the shim itself, written for this project: the desktop-Chrome
  user-agent fix (Dopame's webview sends an empty UA, which crashes the
  vault's `isMobile()` at boot) plus the `crypto.subtle` polyfill. It uses
  the `__vaultwardenCryptoLibs` global from `noble.bundle.js` and the
  `forge` global from `forge.min.js`. It patches the existing `crypto.subtle`
  object in place and leaves the native `digest` and `getRandomValues`
  alone.

## What the shim covers

`digest` stays native (Dopame provides it). Everything else is
polyfilled: `importKey`, `exportKey`, `generateKey`, `deriveBits`,
`deriveKey`, `encrypt`, `decrypt`, `sign`, `verify`, `wrapKey`,
`unwrapKey` — PBKDF2 (SHA-256/512), HKDF, HMAC, AES-CBC/GCM, RSA-OAEP /
RSASSA-PKCS1-v1_5 / RSA-PSS, ECDH/ECDSA P-256. The Bitwarden encryption
format is unchanged: the same keys, ciphertexts and key exports a real
browser produces.

Validation: `node scripts/test-shim-node.mjs` loads the three files into a
vm context that mimics the Dopame webview (`subtle` with only `digest`,
empty UA) and cross-checks every method against Node's built-in WebCrypto
in both directions — **16/16 pass**. Notable timings on the test machine:
PBKDF2-SHA256 600k iterations ≈ 2.8 s (async, the page stays responsive),
RSA-2048 key generation ≈ 0.5–2 s, RSA private-key decrypt ≈ 1.4 s
(forge jsbn; happens rarely, e.g. when an organization key is decrypted).

Limitations (documented, not hidden): AES-GCM only supports tagLength 128;
no AES-CTR / AES-KW; no Argon2id (the vault offers it as a KDF option but
PBKDF2 is the default); ECDH/ECDSA only P-256. Noble 2.x API notes that
bit us: `getPublicKey(priv)` defaults to the 33-byte compressed point
(the shim asks for uncompressed with `false`), `getSharedSecret` returns
the 33-byte compressed point (the shim drops the prefix byte to get the
32-byte x-coordinate WebCrypto expects), `p256.sign`/`verify` hash their
input by default (`prehash: true`, so the shim passes
`{ prehash: false }` with its already-hashed digest), and
`p256.utils.randomSecretKey` is the 2.x name for the old
`randomPrivateKey`.

## Rebuilding

After changing `scripts/shim-vendor-entry.js` or upgrading a dependency,
re-run the `bun build` command above, copy `forge.min.js` again from
`node_modules/node-forge/dist/`, and re-run `acdev build` to check the
package still contains `web/vendor/` with all three files. `shim.js` is
edited directly (it is source, not generated).

## Why three files instead of one bundle

Each file keeps its own provenance (a published library build or readable
project source) instead of hiding everything in one generated blob, and
the backend can log exactly which file is missing if the package is
incomplete. The page sees a single concatenated script either way.
