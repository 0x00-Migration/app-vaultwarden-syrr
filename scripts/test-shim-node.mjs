// Node cross-validation for the crypto shim (public/vendor/*).
//
// Loads noble.bundle.js + forge.min.js + shim.js into a vm context that
// mimics the Dopame webview (crypto.subtle with ONLY digest, empty
// navigator.userAgent/vendor), then checks every shim method against
// Node's built-in WebCrypto (the oracle): same inputs must give the same
// outputs, in both directions.
//
// Usage: node scripts/test-shim-node.mjs
import { readFileSync } from 'node:fs';
import { webcrypto } from 'node:crypto';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const nodeSubtle = webcrypto.subtle;

// --- fake Dopame webview ---------------------------------------------------
// crypto.subtle with ONLY digest (bound to Node's), empty UA/vendor.
function Navigator() {}
Object.defineProperty(Navigator.prototype, 'userAgent', { get: () => '', configurable: true });
Object.defineProperty(Navigator.prototype, 'vendor', { get: () => '', configurable: true });
const navigatorStub = new Navigator();
const cryptoStub = {
  getRandomValues: (arr) => webcrypto.getRandomValues(arr),
  subtle: { digest: nodeSubtle.digest.bind(nodeSubtle) },
};
const sandbox = {
  console,
  Navigator,
  navigator: navigatorStub,
  crypto: cryptoStub,
  TextEncoder,
  TextDecoder,
  DOMException,
  URL,
  setTimeout,
  clearTimeout,
  setInterval,
  clearInterval,
  setImmediate,
  clearImmediate,
  queueMicrotask,
};
sandbox.window = sandbox;
sandbox.self = sandbox;
vm.createContext(sandbox);
for (const f of ['noble.bundle.js', 'forge.min.js', 'shim.js']) {
  vm.runInContext(readFileSync(join(ROOT, 'public', 'vendor', f), 'utf8'), sandbox, { filename: f });
}
const subtle = sandbox.crypto.subtle;
const shimStatus = sandbox.__vaultwardenCryptoShim;

// --- helpers ---------------------------------------------------------------
const enc = new TextEncoder();
let pass = 0, fail = 0;
const failures = [];
function eq(a, b) {
  const x = new Uint8Array(a), y = new Uint8Array(b);
  if (x.length !== y.length) return false;
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return false;
  return true;
}
function hex(b) { return Buffer.from(b).toString('hex'); }
async function check(name, fn) {
  try {
    await fn();
    pass++;
    console.log('PASS ' + name);
  } catch (e) {
    fail++;
    failures.push(name);
    console.log('FAIL ' + name + ': ' + (e && e.message ? e.message : String(e)));
  }
}
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }

const results = [];

// --- install checks ----------------------------------------------------------
await check('install: UA fixed', () => {
  assert(sandbox.navigator.userAgent.startsWith('Mozilla/5.0'), 'UA still empty: ' + JSON.stringify(sandbox.navigator.userAgent));
  assert(sandbox.navigator.vendor === 'Google Inc.', 'vendor wrong: ' + JSON.stringify(sandbox.navigator.vendor));
});
await check('install: methods present', () => {
  for (const m of ['digest', 'importKey', 'exportKey', 'generateKey', 'deriveBits', 'deriveKey', 'encrypt', 'decrypt', 'sign', 'verify', 'wrapKey', 'unwrapKey']) {
    assert(typeof subtle[m] === 'function', m + ' missing');
  }
  assert(shimStatus.subtle.digest === 'native', 'digest should stay native, got ' + shimStatus.subtle.digest);
  console.log('  shim status: ' + JSON.stringify(shimStatus.subtle));
});

// --- digest (native passthrough) ---------------------------------------------
await check('digest SHA-256/512/1 passthrough', async () => {
  for (const alg of ['SHA-256', 'SHA-512', 'SHA-1']) {
    const data = enc.encode('hello vault');
    const a = await subtle.digest(alg, data);
    const b = await nodeSubtle.digest(alg, data);
    assert(eq(a, b), alg + ' mismatch');
  }
});

// --- PBKDF2 ------------------------------------------------------------------
await check('PBKDF2-SHA256 600k iterations == node', async () => {
  const salt = webcrypto.getRandomValues(new Uint8Array(16));
  const t0 = Date.now();
  const k1 = await subtle.importKey('raw', enc.encode('TestMaster123!'), 'PBKDF2', false, ['deriveBits']);
  const d1 = await subtle.deriveBits({ name: 'PBKDF2', salt, iterations: 600000, hash: 'SHA-256' }, k1, 256);
  const ms = Date.now() - t0;
  const k2 = await nodeSubtle.importKey('raw', enc.encode('TestMaster123!'), 'PBKDF2', false, ['deriveBits']);
  const d2 = await nodeSubtle.deriveBits({ name: 'PBKDF2', salt, iterations: 600000, hash: 'SHA-256' }, k2, 256);
  assert(eq(d1, d2), 'PBKDF2 output mismatch');
  results.push('PBKDF2-SHA256 600k: ' + ms + 'ms (shim, async)');
});
await check('PBKDF2-SHA512 100k iterations == node', async () => {
  const salt = webcrypto.getRandomValues(new Uint8Array(16));
  const k1 = await subtle.importKey('raw', enc.encode('pw'), 'PBKDF2', false, ['deriveBits']);
  const d1 = await subtle.deriveBits({ name: 'PBKDF2', salt, iterations: 100000, hash: { name: 'SHA-512' } }, k1, 512);
  const k2 = await nodeSubtle.importKey('raw', enc.encode('pw'), 'PBKDF2', false, ['deriveBits']);
  const d2 = await nodeSubtle.deriveBits({ name: 'PBKDF2', salt, iterations: 100000, hash: 'SHA-512' }, k2, 512);
  assert(eq(d1, d2), 'PBKDF2-SHA512 mismatch');
});

// --- HKDF ----------------------------------------------------------------------
await check('HKDF-SHA256 == node', async () => {
  const salt = webcrypto.getRandomValues(new Uint8Array(16));
  const info = enc.encode('vault');
  const k1 = await subtle.importKey('raw', webcrypto.getRandomValues(new Uint8Array(32)), 'HKDF', true, ['deriveBits']);
  const d1 = await subtle.deriveBits({ name: 'HKDF', salt, info, hash: 'SHA-256' }, k1, 256);
  const k2 = await nodeSubtle.importKey('raw', await subtle.exportKey('raw', k1), 'HKDF', false, ['deriveBits']);
  const d2 = await nodeSubtle.deriveBits({ name: 'HKDF', salt, info, hash: 'SHA-256' }, k2, 256);
  assert(eq(d1, d2), 'HKDF mismatch');
});

// --- HMAC ----------------------------------------------------------------------
await check('HMAC-SHA256 sign/verify == node', async () => {
  const raw = webcrypto.getRandomValues(new Uint8Array(32));
  const k1 = await subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
  const k2 = await nodeSubtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
  const data = enc.encode('ciphertext to authenticate');
  const s1 = await subtle.sign('HMAC', k1, data);
  const s2 = await nodeSubtle.sign('HMAC', k2, data);
  assert(eq(s1, s2), 'HMAC sign mismatch');
  assert(await subtle.verify('HMAC', k1, s2, data), 'shim verify of node sig failed');
  assert(await nodeSubtle.verify('HMAC', k2, s1, data), 'node verify of shim sig failed');
  assert(!(await subtle.verify('HMAC', k1, s2, enc.encode('tampered'))), 'tampered verify should be false');
});

// --- AES-CBC -------------------------------------------------------------------
await check('AES-CBC encrypt/decrypt cross-check (128/192/256, padding edges)', async () => {
  for (const bits of [128, 192, 256]) {
    const raw = webcrypto.getRandomValues(new Uint8Array(bits / 8));
    const k1 = await subtle.importKey('raw', raw, 'AES-CBC', false, ['encrypt', 'decrypt']);
    const k2 = await nodeSubtle.importKey('raw', raw, 'AES-CBC', false, ['encrypt', 'decrypt']);
    for (const plain of [new Uint8Array(0), enc.encode('x'), enc.encode('0123456789abcdef'), enc.encode('0123456789abcdefg'), webcrypto.getRandomValues(new Uint8Array(100))]) {
      const iv = webcrypto.getRandomValues(new Uint8Array(16));
      const c1 = await subtle.encrypt({ name: 'AES-CBC', iv }, k1, plain);
      const p2 = await nodeSubtle.decrypt({ name: 'AES-CBC', iv }, k2, c1);
      assert(eq(p2, plain), 'node cannot decrypt shim CBC (' + bits + ', len ' + plain.length + ')');
      const c2 = await nodeSubtle.encrypt({ name: 'AES-CBC', iv }, k2, plain);
      const p1 = await subtle.decrypt({ name: 'AES-CBC', iv }, k1, c2);
      assert(eq(p1, plain), 'shim cannot decrypt node CBC (' + bits + ', len ' + plain.length + ')');
    }
  }
});

// --- AES-GCM -------------------------------------------------------------------
await check('AES-GCM encrypt/decrypt cross-check (+AAD)', async () => {
  for (const bits of [128, 256]) {
    const raw = webcrypto.getRandomValues(new Uint8Array(bits / 8));
    const k1 = await subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
    const k2 = await nodeSubtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
    for (const [plain, aad] of [[enc.encode('secret note'), undefined], [enc.encode(''), enc.encode('header')], [webcrypto.getRandomValues(new Uint8Array(64)), enc.encode('aad')]]) {
      const iv = webcrypto.getRandomValues(new Uint8Array(12));
      const alg = aad ? { name: 'AES-GCM', iv, additionalData: aad, tagLength: 128 } : { name: 'AES-GCM', iv, tagLength: 128 };
      const c1 = await subtle.encrypt(alg, k1, plain);
      const p2 = await nodeSubtle.decrypt(alg, k2, c1);
      assert(eq(p2, plain), 'node cannot decrypt shim GCM');
      const c2 = await nodeSubtle.encrypt(alg, k2, plain);
      const p1 = await subtle.decrypt(alg, k1, c2);
      assert(eq(p1, plain), 'shim cannot decrypt node GCM');
    }
  }
  // tampered tag must fail
  const raw = webcrypto.getRandomValues(new Uint8Array(32));
  const k1 = await subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
  const iv = webcrypto.getRandomValues(new Uint8Array(12));
  const c = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv, tagLength: 128 }, k1, enc.encode('x')));
  c[c.length - 1] ^= 1;
  let threw = false;
  try { await subtle.decrypt({ name: 'AES-GCM', iv, tagLength: 128 }, k1, c); } catch (e) { threw = true; }
  assert(threw, 'tampered GCM should throw');
});

// --- AES generateKey / import-export --------------------------------------------
await check('AES generateKey + export/import raw roundtrip', async () => {
  const k = await subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
  const raw = await subtle.exportKey('raw', k);
  assert(new Uint8Array(raw).length === 32, 'exported key length');
  const k2 = await subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt']);
  const iv = webcrypto.getRandomValues(new Uint8Array(12));
  const c = await subtle.encrypt({ name: 'AES-GCM', iv }, k2, enc.encode('roundtrip'));
  assert(eq(await subtle.decrypt({ name: 'AES-GCM', iv }, k, c), enc.encode('roundtrip')), 'roundtrip failed');
});

// --- RSA-OAEP -------------------------------------------------------------------
await check('RSA-OAEP SHA-256 cross-check (spki/pkcs8/jwk)', async () => {
  const t0 = Date.now();
  const kp = await subtle.generateKey({ name: 'RSA-OAEP', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['encrypt', 'decrypt']);
  results.push('RSA-2048 generateKey: ' + (Date.now() - t0) + 'ms (shim, forge)');
  const spki = await subtle.exportKey('spki', kp.publicKey);
  const pkcs8 = await subtle.exportKey('pkcs8', kp.privateKey);
  const jwkPub = await subtle.exportKey('jwk', kp.publicKey);
  const jwkPriv = await subtle.exportKey('jwk', kp.privateKey);
  const nodePub = await nodeSubtle.importKey('spki', spki, { name: 'RSA-OAEP', hash: 'SHA-256' }, true, ['encrypt']);
  const nodePriv = await nodeSubtle.importKey('pkcs8', pkcs8, { name: 'RSA-OAEP', hash: 'SHA-256' }, true, ['decrypt']);
  const msg = enc.encode('organization shared key material');
  const c1 = await nodeSubtle.encrypt({ name: 'RSA-OAEP' }, nodePub, msg);
  assert(eq(await subtle.decrypt({ name: 'RSA-OAEP' }, kp.privateKey, c1), msg), 'shim cannot decrypt node OAEP');
  const c2 = await subtle.encrypt({ name: 'RSA-OAEP' }, kp.publicKey, msg);
  assert(eq(await nodeSubtle.decrypt({ name: 'RSA-OAEP' }, nodePriv, c2), msg), 'node cannot decrypt shim OAEP');
  // JWK roundtrip both ways
  const shimPub2 = await subtle.importKey('jwk', jwkPub, { name: 'RSA-OAEP', hash: 'SHA-256' }, true, ['encrypt']);
  const shimPriv2 = await subtle.importKey('jwk', jwkPriv, { name: 'RSA-OAEP', hash: 'SHA-256' }, true, ['decrypt']);
  const c3 = await subtle.encrypt({ name: 'RSA-OAEP' }, shimPub2, msg);
  assert(eq(await subtle.decrypt({ name: 'RSA-OAEP' }, shimPriv2, c3), msg), 'JWK roundtrip failed');
  const nodePub2 = await nodeSubtle.importKey('jwk', jwkPub, { name: 'RSA-OAEP', hash: 'SHA-256' }, true, ['encrypt']);
  const c4 = await nodeSubtle.encrypt({ name: 'RSA-OAEP' }, nodePub2, msg);
  assert(eq(await subtle.decrypt({ name: 'RSA-OAEP' }, kp.privateKey, c4), msg), 'node JWK encrypt / shim decrypt failed');
  // pkcs8 roundtrips: shim export -> shim import, and node export -> shim import
  const pkcs8Shim = await subtle.exportKey('pkcs8', kp.privateKey);
  const kpShim2 = await subtle.importKey('pkcs8', pkcs8Shim, { name: 'RSA-OAEP', hash: 'SHA-256' }, true, ['decrypt']);
  const c5 = await subtle.encrypt({ name: 'RSA-OAEP' }, kp.publicKey, msg);
  assert(eq(await subtle.decrypt({ name: 'RSA-OAEP' }, kpShim2, c5), msg), 'shim pkcs8 roundtrip failed');
  const nodeKp = await nodeSubtle.generateKey({ name: 'RSA-OAEP', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['encrypt', 'decrypt']);
  const pkcs8Node = await nodeSubtle.exportKey('pkcs8', nodeKp.privateKey);
  const kpNode2 = await subtle.importKey('pkcs8', pkcs8Node, { name: 'RSA-OAEP', hash: 'SHA-256' }, true, ['decrypt']);
  const c6 = await nodeSubtle.encrypt({ name: 'RSA-OAEP' }, nodeKp.publicKey, msg);
  assert(eq(await subtle.decrypt({ name: 'RSA-OAEP' }, kpNode2, c6), msg), 'node pkcs8 -> shim import failed');
});

// --- RSASSA-PKCS1-v1_5 -----------------------------------------------------------
await check('RSASSA-PKCS1-v1_5 sign/verify cross-check', async () => {
  const kp = await subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
  const data = enc.encode('sign me');
  const s1 = await subtle.sign('RSASSA-PKCS1-v1_5', kp.privateKey, data);
  const spki = await subtle.exportKey('spki', kp.publicKey);
  const nodePub = await nodeSubtle.importKey('spki', spki, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, true, ['verify']);
  assert(await nodeSubtle.verify('RSASSA-PKCS1-v1_5', nodePub, s1, data), 'node cannot verify shim signature');
  const s2 = await nodeSubtle.sign('RSASSA-PKCS1-v1_5', await nodeSubtle.importKey('pkcs8', await subtle.exportKey('pkcs8', kp.privateKey), { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, true, ['sign']), data);
  assert(await subtle.verify('RSASSA-PKCS1-v1_5', kp.publicKey, s2, data), 'shim cannot verify node signature');
  assert(!(await subtle.verify('RSASSA-PKCS1-v1_5', kp.publicKey, s2, enc.encode('other'))), 'tampered verify should be false');
});

// --- ECDH P-256 ------------------------------------------------------------------
await check('ECDH P-256 deriveBits cross-check (raw/jwk)', async () => {
  const kpA = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const kpB = await nodeSubtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const rawA = await subtle.exportKey('raw', kpA.publicKey);
  const jwkA = await subtle.exportKey('jwk', kpA.privateKey);
  const nodePubA = await nodeSubtle.importKey('raw', rawA, { name: 'ECDH', namedCurve: 'P-256' }, true, []);
  const shimPubB = await subtle.importKey('raw', await nodeSubtle.exportKey('raw', kpB.publicKey), { name: 'ECDH', namedCurve: 'P-256' }, true, []);
  const s1 = await subtle.deriveBits({ name: 'ECDH', public: shimPubB }, kpA.privateKey, 256);
  const s2 = await nodeSubtle.deriveBits({ name: 'ECDH', public: nodePubA }, kpB.privateKey, 256);
  assert(eq(s1, s2), 'ECDH shared secret mismatch, shim=' + hex(s1).slice(0, 16) + ' node=' + hex(s2).slice(0, 16));
  // JWK import path (the vault's getPublicKeyFromPrivate flow)
  const shimPubFromJwk = await subtle.importKey('jwk', { kty: jwkA.kty, crv: jwkA.crv, x: jwkA.x, y: jwkA.y }, { name: 'ECDH', namedCurve: 'P-256' }, true, []);
  const rawFromJwk = await subtle.exportKey('raw', shimPubFromJwk);
  assert(eq(rawFromJwk, rawA), 'ECDH jwk->raw roundtrip mismatch');
  // spki export/import
  const spki = await subtle.exportKey('spki', kpA.publicKey);
  const nodePubSpki = await nodeSubtle.importKey('spki', spki, { name: 'ECDH', namedCurve: 'P-256' }, true, []);
  const s3 = await nodeSubtle.deriveBits({ name: 'ECDH', public: nodePubSpki }, kpB.privateKey, 256);
  assert(eq(s3, s2), 'ECDH spki path mismatch');
});

// --- ECDSA -----------------------------------------------------------------------
await check('ECDSA P-256 sign/verify cross-check', async () => {
  const kp = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const data = enc.encode('ecdsa me');
  const sig = await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, kp.privateKey, data);
  assert(new Uint8Array(sig).length === 64, 'ECDSA sig should be 64-byte r||s, got ' + new Uint8Array(sig).length);
  const nodePub = await nodeSubtle.importKey('spki', await subtle.exportKey('spki', kp.publicKey), { name: 'ECDSA', namedCurve: 'P-256' }, true, ['verify']);
  assert(await nodeSubtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, nodePub, sig, data), 'node cannot verify shim ECDSA');
});

// --- wrap/unwrap -------------------------------------------------------------------
await check('wrapKey/unwrapKey RSA-OAEP roundtrip', async () => {
  const wrapKp = await subtle.generateKey({ name: 'RSA-OAEP', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['wrapKey', 'unwrapKey']);
  const aes = await subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
  const wrapped = await subtle.wrapKey('raw', aes, wrapKp.publicKey, { name: 'RSA-OAEP' });
  const unwrapped = await subtle.unwrapKey('raw', wrapped, wrapKp.privateKey, { name: 'RSA-OAEP' }, { name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
  const iv = webcrypto.getRandomValues(new Uint8Array(12));
  const c = await subtle.encrypt({ name: 'AES-GCM', iv }, unwrapped, enc.encode('wrapped key works'));
  assert(eq(await subtle.decrypt({ name: 'AES-GCM', iv }, aes, c), enc.encode('wrapped key works')), 'unwrapped key mismatch');
});

// --- extractable enforcement ---------------------------------------------------------
await check('non-extractable key export throws', async () => {
  const k = await subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt']);
  let threw = false;
  try { await subtle.exportKey('raw', k); } catch (e) { threw = true; }
  assert(threw, 'export of non-extractable key should throw');
});

console.log('\n' + results.join('\n'));
console.log(`\n${pass} passed, ${fail} failed${failures.length ? ' (' + failures.join(', ') + ')' : ''}`);
process.exit(fail ? 1 : 0);
