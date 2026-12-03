// vaultwarden crypto shim for Dopame OS (acdev 0.1.3 webview).
//
// Why this file exists: Dopame's page context provides crypto.getRandomValues
// and crypto.subtle.digest, but every other crypto.subtle method is
// undefined (importKey, exportKey, generateKey, deriveBits, deriveKey,
// encrypt, decrypt, sign, verify, wrapKey, unwrapKey). The Bitwarden web
// vault needs all of them (PBKDF2, AES-CBC/GCM, RSA, HMAC, HKDF, ECDH), so
// this script polyfills the missing methods in place, keeping the Bitwarden
// encryption format unchanged (the Vaultwarden server only accepts that
// format). Native digest and getRandomValues are left alone.
//
// The script also fixes navigator.userAgent/vendor: Dopame's webview sends
// both as empty strings, and the vault's isMobile() does
// (userAgent || vendor || opera).substr(0, 4), which throws at boot and
// stops Angular from starting. A desktop Chrome UA is provided when the
// real one is empty.
//
// How it runs: public/vendor/noble.bundle.js (pure-JS primitives from
// @noble/*) and public/vendor/forge.min.js (node-forge, for RSA) are loaded
// first; this file uses their globals. The backend concatenates the three
// files and serves them as /__crypto-shim.js, injected into the web vault
// HTML before </head>, so this runs before any app script.
//
// What is NOT covered (documented, not silent):
// - AES-GCM tagLength other than 128 (noble's GCM is fixed 16-byte tags;
//   the vault only uses 128).
// - AES-CTR / AES-KW (not used by the vault).
// - Argon2id KDF (not WebCrypto; the vault defaults to PBKDF2).
// - ECDH/ECDSA curves other than P-256.
// See README.md "Crypto shim" for the full list and the verification steps.
(function () {
  'use strict';

  var LIBS = globalThis.__vaultwardenCryptoLibs || null;
  var forge = globalThis.forge || null;

  // ---- user agent fix (must run before app scripts) ---------------------
  try {
    if (typeof navigator !== 'undefined') {
      var UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
      if (!navigator.userAgent) {
        try { Object.defineProperty(Navigator.prototype, 'userAgent', { get: function () { return UA; }, configurable: true }); } catch (e1) {}
        try { Object.defineProperty(window.navigator, 'userAgent', { get: function () { return UA; }, configurable: true }); } catch (e2) {}
      }
      if (!navigator.vendor) {
        try { Object.defineProperty(Navigator.prototype, 'vendor', { get: function () { return 'Google Inc.'; }, configurable: true }); } catch (e3) {}
      }
    }
  } catch (e) {}

  // ---- errors ------------------------------------------------------------
  function fail(name, msg) {
    var e;
    if (typeof DOMException !== 'undefined') e = new DOMException(msg, name);
    else { e = new Error(msg); e.name = name; }
    return e;
  }
  function opErr(msg) { return fail('OperationError', msg); }
  function notSupp(msg) { return fail('NotSupportedError', msg); }
  function invAcc(msg) { return fail('InvalidAccessError', msg); }
  function dataErr(msg) { return fail('DataError', msg); }

  // ---- byte helpers ------------------------------------------------------
  var B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  function toU8(d) {
    if (d instanceof Uint8Array) return d;
    if (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView(d)) return new Uint8Array(d.buffer, d.byteOffset, d.byteLength);
    // Object.prototype.toString works across realms (unlike instanceof),
    // so a foreign ArrayBuffer (e.g. from another frame) is recognised too.
    var tag = Object.prototype.toString.call(d);
    if (tag === '[object ArrayBuffer]' || tag === '[object SharedArrayBuffer]') return new Uint8Array(d);
    throw new TypeError('expected ArrayBuffer or TypedArray');
  }
  function algName(algorithm) {
    return typeof algorithm === 'string' ? algorithm : algorithm.name;
  }
  function toBuf(u8) { return u8.slice().buffer; }
  function b64urlEncode(bytes) {
    var s = '', i, n;
    for (i = 0; i + 3 <= bytes.length; i += 3) {
      n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
      s += B64[n >> 18] + B64[(n >> 12) & 63] + B64[(n >> 6) & 63] + B64[n & 63];
    }
    if (bytes.length - i === 1) {
      n = bytes[i] << 16;
      s += B64[n >> 18] + B64[(n >> 12) & 63] + '==';
    } else if (bytes.length - i === 2) {
      n = (bytes[i] << 16) | (bytes[i + 1] << 8);
      s += B64[n >> 18] + B64[(n >> 12) & 63] + B64[(n >> 6) & 63] + '=';
    }
    return s.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
  function b64urlDecode(s) {
    s = String(s).replace(/-/g, '+').replace(/_/g, '/');
    var rev = {}, i;
    for (i = 0; i < 64; i++) rev[B64[i]] = i;
    var out = [], acc = 0, nbits = 0, c;
    for (i = 0; i < s.length; i++) {
      c = s[i];
      if (c === '=') break;
      if (!(c in rev)) throw dataErr('invalid base64url');
      acc = (acc << 6) | rev[c];
      nbits += 6;
      if (nbits >= 8) { nbits -= 8; out.push((acc >> nbits) & 0xff); }
    }
    return new Uint8Array(out);
  }
  function bytesToBin(bytes) { return forge.util.binary.raw.encode(bytes); }
  function binToBytes(s) { return forge.util.binary.raw.decode(s); }
  function bytesToHex(bytes) { return forge.util.bytesToHex(bytesToBin(bytes)); }
  function hexToBytes(hex) { return binToBytes(forge.util.hexToBytes(hex)); }
  function bigIntToBytes(bn) {
    var h = bn.toString(16);
    if (h.length % 2) h = '0' + h;
    return hexToBytes(h);
  }
  function bytesToBigInt(bytes) { return new forge.jsbn.BigInteger(bytesToHex(bytes), 16); }

  // ---- hashes ------------------------------------------------------------
  function normHash(h) {
    var name = typeof h === 'string' ? h : (h && h.name) || '';
    name = String(name).toUpperCase().replace(/-/g, '');
    if (name === 'SHA1') return 'SHA-1';
    if (name === 'SHA256') return 'SHA-256';
    if (name === 'SHA384') return 'SHA-384';
    if (name === 'SHA512') return 'SHA-512';
    throw notSupp('unsupported hash: ' + String(name));
  }
  function nobleHash(name) {
    if (!LIBS) throw notSupp('noble bundle missing');
    if (name === 'SHA-1') return LIBS.sha1;
    if (name === 'SHA-256') return LIBS.sha256;
    if (name === 'SHA-384') return LIBS.sha384;
    if (name === 'SHA-512') return LIBS.sha512;
    throw notSupp('unsupported hash: ' + name);
  }
  function hashLenBytes(name) {
    return name === 'SHA-1' ? 20 : name === 'SHA-256' ? 32 : name === 'SHA-384' ? 48 : 64;
  }
  function hashBytes(name, data) { return nobleHash(name)(toU8(data)); }
  function forgeMd(name) {
    if (name === 'SHA-1') return forge.md.sha1.create();
    if (name === 'SHA-256') return forge.md.sha256.create();
    if (name === 'SHA-384') return forge.md.sha384.create();
    if (name === 'SHA-512') return forge.md.sha512.create();
    throw notSupp('unsupported hash: ' + name);
  }

  // ---- key objects -------------------------------------------------------
  // Plain objects shaped like CryptoKey ({type, extractable, algorithm,
  // usages}) plus __kind/__m internals. The vault only passes keys back
  // into subtle calls, so plain objects are enough.
  function makeKey(type, algorithm, extractable, usages, kind, material) {
    return { type: type, extractable: !!extractable, algorithm: algorithm, usages: usages ? usages.slice() : [], __kind: kind, __m: material };
  }
  function needUsage(key, usage) {
    if (!key || key.__kind === undefined) throw new TypeError('not a shim key');
    if (key.usages.indexOf(usage) === -1) throw invAcc('key does not allow usage ' + usage);
  }
  function needAlg(key, name) {
    if (!key || !key.algorithm || key.algorithm.name !== name) throw new TypeError('key algorithm mismatch');
  }

  // P-256 SPKI: fixed 26-byte prefix + 65-byte uncompressed point (91 total).
  var P256_SPKI_PREFIX = [0x30, 0x59, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, 0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07, 0x03, 0x42, 0x00];
  function pointToSpki(point) {
    var out = new Uint8Array(26 + 65);
    out.set(P256_SPKI_PREFIX, 0);
    out.set(point, 26);
    return out;
  }
  function spkiToPoint(der) {
    if (der.length !== 91) throw dataErr('invalid EC SPKI length');
    for (var i = 0; i < 26; i++) if (der[i] !== P256_SPKI_PREFIX[i]) throw dataErr('not a P-256 SPKI');
    var point = der.slice(26);
    if (point[0] !== 4) throw dataErr('invalid EC point');
    return point;
  }

  // ---- importKey / exportKey ---------------------------------------------
  function importKey(format, keyData, algorithm, extractable, keyUsages) {
    var name = typeof algorithm === 'string' ? algorithm : algorithm.name;
    if (name === 'PBKDF2' || name === 'HKDF') {
      if (format !== 'raw') throw notSupp(format + ' not supported for ' + name);
      return makeKey('secret', { name: name }, extractable, keyUsages, 'raw', { bytes: toU8(keyData) });
    }
    if (name === 'AES-CBC' || name === 'AES-GCM' || name === 'AES-CTR' || name === 'AES-KW') {
      if (format !== 'raw') throw notSupp(format + ' not supported for ' + name);
      var b = toU8(keyData);
      if (b.length !== 16 && b.length !== 24 && b.length !== 32) throw dataErr('AES key must be 128, 192 or 256 bits');
      return makeKey('secret', { name: name, length: b.length * 8 }, extractable, keyUsages, 'raw', { bytes: b });
    }
    if (name === 'HMAC') {
      if (format !== 'raw') throw notSupp(format + ' not supported for HMAC');
      var hb = toU8(keyData);
      var hn = normHash((algorithm && algorithm.hash) || 'SHA-256');
      return makeKey('secret', { name: 'HMAC', hash: { name: hn }, length: hb.length * 8 }, extractable, keyUsages, 'raw', { bytes: hb });
    }
    if (name === 'RSA-OAEP' || name === 'RSASSA-PKCS1-v1_5' || name === 'RSA-PSS') {
      if (!forge) throw notSupp('node-forge missing, RSA unavailable');
      var hash = normHash((algorithm && algorithm.hash) || 'SHA-256');
      var pubExp = algorithm.publicExponent ? toU8(algorithm.publicExponent) : new Uint8Array([1, 0, 1]);
      var modLen = algorithm.modulusLength || 2048;
      if (format === 'spki') {
        var pub = forge.pki.publicKeyFromAsn1(forge.asn1.fromDer(bytesToBin(toU8(keyData))));
        return makeKey('public', { name: name, modulusLength: pub.n.bitLength(), publicExponent: bigIntToBytes(pub.e), hash: { name: hash } }, extractable, keyUsages, 'rsa', { forgeKey: pub, isPrivate: false });
      }
      if (format === 'pkcs8') {
        // PKCS#8 PrivateKeyInfo: unwrap the OCTET STRING to the inner
        // RSAPrivateKey. A bare RSAPrivateKey DER (exported by an early
        // version of this shim) is accepted as well.
        var der = forge.asn1.fromDer(bytesToBin(toU8(keyData)));
        var inner = der;
        if (der.value && der.value.length === 3 && der.value[2].type === forge.asn1.Type.OCTETSTRING) {
          inner = forge.asn1.fromDer(der.value[2].value);
        }
        var priv = forge.pki.privateKeyFromAsn1(inner);
        return makeKey('private', { name: name, modulusLength: priv.n.bitLength(), publicExponent: bigIntToBytes(priv.e), hash: { name: hash } }, extractable, keyUsages, 'rsa', { forgeKey: priv, isPrivate: true });
      }
      if (format === 'jwk') {
        var j = keyData;
        if (!j || j.kty !== 'RSA' || !j.n || !j.e) throw dataErr('invalid RSA JWK');
        var n = bytesToBigInt(b64urlDecode(j.n)), e = bytesToBigInt(b64urlDecode(j.e));
        if (j.d) {
          var privKey = forge.pki.setRsaPrivateKey(n, e, bytesToBigInt(b64urlDecode(j.d)), bytesToBigInt(b64urlDecode(j.p)), bytesToBigInt(b64urlDecode(j.q)), bytesToBigInt(b64urlDecode(j.dp)), bytesToBigInt(b64urlDecode(j.dq)), bytesToBigInt(b64urlDecode(j.qi)));
          return makeKey('private', { name: name, modulusLength: modLen, publicExponent: pubExp, hash: { name: hash } }, extractable, keyUsages, 'rsa', { forgeKey: privKey, isPrivate: true });
        }
        var pubKey = forge.pki.setRsaPublicKey(n, e);
        return makeKey('public', { name: name, modulusLength: modLen, publicExponent: pubExp, hash: { name: hash } }, extractable, keyUsages, 'rsa', { forgeKey: pubKey, isPrivate: false });
      }
      throw notSupp('RSA import format ' + format + ' not supported');
    }
    if (name === 'ECDH' || name === 'ECDSA') {
      if (!LIBS) throw notSupp('noble bundle missing, EC unavailable');
      var curve = (algorithm && algorithm.namedCurve) || 'P-256';
      if (curve !== 'P-256') throw notSupp('only P-256 supported, got ' + curve);
      if (format === 'raw') {
        var rb = toU8(keyData);
        if (rb.length !== 65 || rb[0] !== 4) throw dataErr('invalid EC public key data');
        return makeKey('public', { name: name, namedCurve: 'P-256' }, extractable, keyUsages, 'ec', { priv: null, pub: rb });
      }
      if (format === 'jwk') {
        var jw = keyData;
        if (!jw || jw.kty !== 'EC' || jw.crv !== 'P-256' || !jw.x || !jw.y) throw dataErr('invalid EC JWK');
        var x = b64urlDecode(jw.x), y = b64urlDecode(jw.y);
        if (x.length !== 32 || y.length !== 32) throw dataErr('invalid EC JWK coordinates');
        var pubPoint = new Uint8Array(65);
        pubPoint[0] = 4; pubPoint.set(x, 1); pubPoint.set(y, 33);
        if (jw.d) {
          var d = b64urlDecode(jw.d);
          if (d.length !== 32) throw dataErr('invalid EC JWK private key');
          return makeKey('private', { name: name, namedCurve: 'P-256' }, extractable, keyUsages, 'ec', { priv: d, pub: pubPoint });
        }
        return makeKey('public', { name: name, namedCurve: 'P-256' }, extractable, keyUsages, 'ec', { priv: null, pub: pubPoint });
      }
      if (format === 'spki') {
        var point = spkiToPoint(toU8(keyData));
        return makeKey('public', { name: name, namedCurve: 'P-256' }, extractable, keyUsages, 'ec', { priv: null, pub: point });
      }
      throw notSupp('EC import format ' + format + ' not supported');
    }
    throw notSupp('algorithm ' + name + ' not supported');
  }

  function jwkAlgFor(key) {
    var n = key.algorithm.name;
    if (n === 'AES-CBC') return 'A' + key.algorithm.length + 'CBC';
    if (n === 'AES-GCM') return 'A' + key.algorithm.length + 'GCM';
    if (n === 'HMAC') return 'HS' + (key.algorithm.hash.name === 'SHA-256' ? '256' : key.algorithm.hash.name === 'SHA-384' ? '384' : '512');
    return undefined;
  }
  function rsaJwkAlg(key) {
    var n = key.algorithm.name;
    var h = key.algorithm.hash.name;
    var hs = h === 'SHA-256' ? '256' : h === 'SHA-384' ? '384' : h === 'SHA-512' ? '512' : '1';
    if (n === 'RSA-OAEP') return 'RSA-OAEP-' + hs;
    if (n === 'RSASSA-PKCS1-v1_5') return 'RS' + hs;
    if (n === 'RSA-PSS') return 'PS' + hs;
    return undefined;
  }
  function exportKey(format, key) {
    if (!key || key.__kind === undefined) throw new TypeError('not a shim key');
    if (!key.extractable) throw invAcc('key is not extractable');
    if (format === 'raw') {
      if (key.__kind === 'raw') return toBuf(key.__m.bytes);
      if (key.__kind === 'ec') {
        if (key.type === 'public') return toBuf(key.__m.pub);
        return toBuf(key.__m.priv);
      }
      throw notSupp('raw export not supported for ' + key.algorithm.name);
    }
    if (format === 'jwk') {
      if (key.__kind === 'raw') {
        return { kty: 'oct', k: b64urlEncode(key.__m.bytes), alg: jwkAlgFor(key), ext: true, key_ops: key.usages.slice() };
      }
      if (key.__kind === 'rsa') {
        var fk = key.__m.forgeKey;
        var jwk = { kty: 'RSA', n: b64urlEncode(bigIntToBytes(fk.n)), e: b64urlEncode(bigIntToBytes(fk.e)), alg: rsaJwkAlg(key), ext: true, key_ops: key.usages.slice() };
        if (key.type === 'private') {
          jwk.d = b64urlEncode(bigIntToBytes(fk.d));
          jwk.p = b64urlEncode(bigIntToBytes(fk.p));
          jwk.q = b64urlEncode(bigIntToBytes(fk.q));
          jwk.dp = b64urlEncode(bigIntToBytes(fk.dP));
          jwk.dq = b64urlEncode(bigIntToBytes(fk.dQ));
          jwk.qi = b64urlEncode(bigIntToBytes(fk.qInv));
        }
        return jwk;
      }
      if (key.__kind === 'ec') {
        var pub = key.__m.pub;
        var ej = { kty: 'EC', crv: 'P-256', x: b64urlEncode(pub.slice(1, 33)), y: b64urlEncode(pub.slice(33, 65)), ext: true, key_ops: key.usages.slice() };
        if (key.type === 'private') ej.d = b64urlEncode(key.__m.priv);
        return ej;
      }
    }
    if (format === 'spki') {
      if (key.__kind === 'rsa' && key.type === 'public') {
        return toBuf(binToBytes(forge.asn1.toDer(forge.pki.publicKeyToAsn1(key.__m.forgeKey)).getBytes()));
      }
      if (key.__kind === 'ec' && key.type === 'public') return toBuf(pointToSpki(key.__m.pub));
      throw notSupp('spki export not supported for this key');
    }
    if (format === 'pkcs8') {
      if (key.__kind === 'rsa' && key.type === 'private') {
        // Real PKCS#8 PrivateKeyInfo: the inner RSAPrivateKey DER is wrapped
        // in an OCTET STRING with the rsaEncryption algorithm id.
        var rsaPrivDer = forge.asn1.toDer(forge.pki.privateKeyToAsn1(key.__m.forgeKey)).getBytes();
        var pkcs8Asn1 = forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
          forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.INTEGER, false, String.fromCharCode(0)),
          forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
            forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.OID, false, forge.asn1.oidToDer('1.2.840.113549.1.1.1').getBytes()),
            forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.NULL, false, '')
          ]),
          forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.OCTETSTRING, false, rsaPrivDer)
        ]);
        return toBuf(binToBytes(forge.asn1.toDer(pkcs8Asn1).getBytes()));
      }
      throw notSupp('pkcs8 export not supported for this key');
    }
    throw notSupp('export format ' + format + ' not supported');
  }

  // ---- generateKey -------------------------------------------------------
  function expToNumber(bytes) {
    var n = 0;
    for (var i = 0; i < bytes.length; i++) n = n * 256 + bytes[i];
    return n;
  }
  // ---- RSA key generation with native BigInt ------------------------------
  // forge's generateKeyPair falls back to a pure-JS prime search here (no
  // Node crypto, no subtle.generateKey in the webview): it never finished
  // in 30 s in testing and allocated gigabytes. BigInt Miller-Rabin does a
  // 2048-bit keypair in ~0.5 s. forge is still used for the RSA operations
  // themselves (encrypt/decrypt/sign/verify), which are fast once the key
  // exists. Falls back to forge's generator when BigInt is unavailable.
  function bigIntModPow(b, e, m) {
    var r = 1n;
    b = b % m;
    while (e > 0n) { if (e & 1n) r = (r * b) % m; e >>= 1n; b = (b * b) % m; }
    return r;
  }
  function bigIntModInv(a, m) {
    var lm = 1n, hm = 0n, low = a % m, high = m;
    while (low > 1n) {
      var r = high / low, nm = hm - lm * r, nw = high - low * r;
      hm = lm; lm = nm; high = low; low = nw;
    }
    var inv = lm % m;
    return inv < 0n ? inv + m : inv;
  }
  var SMALL_PRIMES = [3, 5, 7, 11, 13, 17, 19, 23, 29, 31, 37, 41, 43, 47, 53, 59, 61, 67, 71, 73, 79, 83, 89, 97, 101, 103, 107, 109, 113, 127, 131, 137, 139, 149, 151, 157, 163, 167, 173, 179, 181, 191, 193, 197, 199, 211, 223, 227, 229, 233, 239, 241, 251];
  function bigIntIsPrime(n, rounds) {
    for (var i = 0; i < SMALL_PRIMES.length; i++) {
      var p = BigInt(SMALL_PRIMES[i]);
      if (n === p) return true;
      if (n % p === 0n) return false;
    }
    var d = n - 1n, s = 0n;
    while ((d & 1n) === 0n) { d >>= 1n; s++; }
    var bytes = new Uint8Array(128);
    for (var r = 0; r < rounds; r++) {
      crypto.getRandomValues(bytes);
      var hex = '';
      for (var j = 0; j < bytes.length; j++) hex += bytes[j].toString(16).padStart(2, '0');
      var a = 2n + (BigInt('0x' + hex) % (n - 3n));
      var x = bigIntModPow(a, d, n);
      if (x === 1n || x === n - 1n) continue;
      var cont = false;
      for (var k = 1n; k < s; k++) { x = (x * x) % n; if (x === n - 1n) { cont = true; break; } }
      if (!cont) return false;
    }
    return true;
  }
  function bigIntGenPrime(bits, e) {
    var bytes = new Uint8Array(Math.ceil(bits / 8));
    for (;;) {
      crypto.getRandomValues(bytes);
      bytes[0] |= 0x80;
      bytes[bytes.length - 1] |= 1;
      var hex = '';
      for (var j = 0; j < bytes.length; j++) hex += bytes[j].toString(16).padStart(2, '0');
      var cand = BigInt('0x' + hex);
      if (cand % BigInt(e) === 1n) continue; // keep gcd(e, p-1) == 1
      if (bigIntIsPrime(cand, 16)) return cand;
    }
  }
  function bigIntForge(n) {
    var h = n.toString(16);
    if (h.length % 2) h = '0' + h;
    return new forge.jsbn.BigInteger(h, 16);
  }
  function rsaGenerateKeyPairBigInt(bits, e) {
    var p, q, n;
    do {
      p = bigIntGenPrime(bits / 2, e);
      q = bigIntGenPrime(bits / 2, e);
      n = p * q;
    } while (n.toString(2).length !== bits || p === q);
    if (p < q) { var t = p; p = q; q = t; }
    var phi = (p - 1n) * (q - 1n);
    var d = bigIntModInv(BigInt(e), phi);
    var dP = d % (p - 1n), dQ = d % (q - 1n), qInv = bigIntModInv(q, p);
    return {
      publicKey: forge.pki.setRsaPublicKey(bigIntForge(n), bigIntForge(BigInt(e))),
      privateKey: forge.pki.setRsaPrivateKey(bigIntForge(n), bigIntForge(BigInt(e)), bigIntForge(d), bigIntForge(p), bigIntForge(q), bigIntForge(dP), bigIntForge(dQ), bigIntForge(qInv))
    };
  }
  function generateKey(algorithm, extractable, keyUsages) {
    var name = algName(algorithm);
    if (name === 'AES-CBC' || name === 'AES-GCM' || name === 'AES-CTR') {
      var len = algorithm.length || 256;
      if (len !== 128 && len !== 192 && len !== 256) throw fail('SyntaxError', 'invalid AES length');
      var bytes = new Uint8Array(len / 8);
      crypto.getRandomValues(bytes);
      return makeKey('secret', { name: name, length: len }, extractable, keyUsages, 'raw', { bytes: bytes });
    }
    if (name === 'HMAC') {
      var hn = normHash((algorithm && algorithm.hash) || 'SHA-256');
      var hlen = algorithm.length || hashLenBytes(hn) * 8;
      var hb = new Uint8Array(hlen / 8);
      crypto.getRandomValues(hb);
      return makeKey('secret', { name: 'HMAC', hash: { name: hn }, length: hlen }, extractable, keyUsages, 'raw', { bytes: hb });
    }
    if (name === 'RSA-OAEP' || name === 'RSASSA-PKCS1-v1_5' || name === 'RSA-PSS') {
      if (!forge) throw notSupp('node-forge missing, RSA unavailable');
      var bits = algorithm.modulusLength || 2048;
      var exp = algorithm.publicExponent ? expToNumber(toU8(algorithm.publicExponent)) : 65537;
      var hash = normHash((algorithm && algorithm.hash) || 'SHA-256');
      var pubExp = algorithm.publicExponent ? toU8(algorithm.publicExponent) : new Uint8Array([1, 0, 1]);
      var alg = { name: name, modulusLength: bits, publicExponent: pubExp, hash: { name: hash } };
      // BigInt keygen (~0.5 s for 2048 bits); forge's own generator is the
      // fallback only, it never finished in the Dopame-like context.
      if (typeof BigInt === 'function') {
        var kp = rsaGenerateKeyPairBigInt(bits, exp);
        return {
          publicKey: makeKey('public', alg, extractable, keyUsages, 'rsa', { forgeKey: kp.publicKey, isPrivate: false }),
          privateKey: makeKey('private', alg, extractable, keyUsages, 'rsa', { forgeKey: kp.privateKey, isPrivate: true })
        };
      }
      return new Promise(function (resolve, reject) {
        forge.pki.rsa.generateKeyPair({ bits: bits, e: exp }, function (err, kp2) {
          if (err) { reject(opErr('RSA key generation failed: ' + (err && err.message ? err.message : String(err)))); return; }
          resolve({
            publicKey: makeKey('public', alg, extractable, keyUsages, 'rsa', { forgeKey: kp2.publicKey, isPrivate: false }),
            privateKey: makeKey('private', alg, extractable, keyUsages, 'rsa', { forgeKey: kp2.privateKey, isPrivate: true })
          });
        });
      });
    }
    if (name === 'ECDH' || name === 'ECDSA') {
      if (!LIBS) throw notSupp('noble bundle missing, EC unavailable');
      if ((algorithm.namedCurve || 'P-256') !== 'P-256') throw notSupp('only P-256 supported');
      var priv = (LIBS.p256.utils.randomSecretKey || LIBS.p256.utils.randomPrivateKey)();
      var pub = LIBS.p256.getPublicKey(priv, false); // uncompressed 65-byte point (04||x||y); noble 2.x defaults to compressed 33-byte
      var ealg = { name: name, namedCurve: 'P-256' };
      return {
        publicKey: makeKey('public', ealg, extractable, keyUsages, 'ec', { priv: null, pub: pub }),
        privateKey: makeKey('private', ealg, extractable, keyUsages, 'ec', { priv: priv, pub: pub })
      };
    }
    throw notSupp('generateKey for ' + name + ' not supported');
  }

  // ---- deriveBits / deriveKey --------------------------------------------
  function deriveBits(algorithm, baseKey, length) {
    var name = algName(algorithm);
    if (name === 'PBKDF2') {
      if (!LIBS) throw notSupp('noble bundle missing');
      needUsage(baseKey, 'deriveBits');
      var salt = toU8(algorithm.salt);
      var iters = algorithm.iterations;
      if (!iters || iters < 1) throw new TypeError('invalid PBKDF2 iterations');
      var hash = normHash(algorithm.hash || 'SHA-256');
      if (length && length % 8 !== 0) throw new TypeError('deriveBits length must be a multiple of 8');
      var dkLen = length ? length / 8 : hashLenBytes(hash);
      // Async variant keeps the page responsive during 600k iterations;
      // it needs setTimeout, so fall back to the sync version where the
      // page context does not provide one.
      if (typeof setTimeout === 'function' && LIBS.pbkdf2Async) {
        return LIBS.pbkdf2Async(nobleHash(hash), baseKey.__m.bytes, salt, { c: iters, dkLen: dkLen }).then(function (out) { return toBuf(out); });
      }
      return toBuf(LIBS.pbkdf2(nobleHash(hash), baseKey.__m.bytes, salt, { c: iters, dkLen: dkLen }));
    }
    if (name === 'HKDF') {
      if (!LIBS) throw notSupp('noble bundle missing');
      needUsage(baseKey, 'deriveBits');
      var hhash = normHash(algorithm.hash || 'SHA-256');
      var saltB = algorithm.salt == null ? undefined : toU8(algorithm.salt);
      var infoB = algorithm.info == null ? undefined : toU8(algorithm.info);
      if (length && length % 8 !== 0) throw new TypeError('deriveBits length must be a multiple of 8');
      var len = length ? length / 8 : hashLenBytes(hhash);
      return toBuf(LIBS.hkdf(nobleHash(hhash), baseKey.__m.bytes, saltB, infoB, len));
    }
    if (name === 'ECDH') {
      if (!LIBS) throw notSupp('noble bundle missing');
      needUsage(baseKey, 'deriveBits');
      var pub = algorithm.public;
      if (!pub || pub.__kind !== 'ec' || pub.type !== 'public') throw new TypeError('ECDH public key required');
      var secret = LIBS.p256.getSharedSecret(baseKey.__m.priv, pub.__m.pub).slice(1); // x-coordinate only (32 bytes); noble returns the 33-byte compressed point
      if (!length) return toBuf(secret);
      if (length > 256) throw new TypeError('ECDH deriveBits length exceeds 256');
      if (length % 8 !== 0) throw new TypeError('deriveBits length must be a multiple of 8');
      return toBuf(secret.slice(0, length / 8));
    }
    throw notSupp('deriveBits for ' + name + ' not supported');
  }
  function deriveKey(algorithm, baseKey, derivedKeyAlgorithm, extractable, keyUsages) {
    var len = derivedKeyAlgorithm.length;
    if (derivedKeyAlgorithm.name === 'HMAC') {
      len = derivedKeyAlgorithm.length || hashLenBytes(normHash(derivedKeyAlgorithm.hash || 'SHA-256')) * 8;
    }
    return Promise.resolve(deriveBits(algorithm, baseKey, len || null)).then(function (bits) {
      return importKey('raw', bits, derivedKeyAlgorithm, extractable, keyUsages);
    });
  }

  // ---- encrypt / decrypt ---------------------------------------------------
  function aesCbcOp(mode, algorithm, key, data) {
    if (!LIBS) throw notSupp('noble bundle missing');
    needUsage(key, mode);
    needAlg(key, 'AES-CBC');
    var iv = toU8(algorithm.iv);
    if (iv.length !== 16) throw dataErr('AES-CBC iv must be 16 bytes');
    var c = LIBS.aesCbc(key.__m.bytes, iv);
    try {
      return toBuf(mode === 'encrypt' ? c.encrypt(toU8(data)) : c.decrypt(toU8(data)));
    } catch (e) {
      throw opErr('AES-CBC ' + mode + ' failed: ' + (e && e.message ? e.message : String(e)));
    }
  }
  function aesGcmOp(mode, algorithm, key, data) {
    if (!LIBS) throw notSupp('noble bundle missing');
    needUsage(key, mode);
    needAlg(key, 'AES-GCM');
    var iv = toU8(algorithm.iv);
    var tagLen = algorithm.tagLength == null ? 128 : algorithm.tagLength;
    if (tagLen !== 128) throw notSupp('AES-GCM tagLength ' + tagLen + ' not supported (only 128)');
    var aad = algorithm.additionalData == null ? undefined : toU8(algorithm.additionalData);
    var g = LIBS.aesGcm(key.__m.bytes, iv, aad);
    try {
      return toBuf(mode === 'encrypt' ? g.encrypt(toU8(data)) : g.decrypt(toU8(data)));
    } catch (e) {
      throw opErr('AES-GCM ' + mode + ' failed: ' + (e && e.message ? e.message : String(e)));
    }
  }
  function rsaOaepOp(mode, algorithm, key, data, usage) {
    if (!forge) throw notSupp('node-forge missing, RSA unavailable');
    needUsage(key, usage || mode);
    needAlg(key, 'RSA-OAEP');
    var hash = normHash((algorithm && algorithm.hash) || (key.algorithm.hash && key.algorithm.hash.name) || 'SHA-256');
    var opts = { md: forgeMd(hash), mgf1: { md: forgeMd(hash) } };
    if (algorithm.label != null) opts.label = bytesToBin(toU8(algorithm.label));
    var bin = bytesToBin(toU8(data));
    try {
      if (mode === 'encrypt') return toBuf(binToBytes(key.__m.forgeKey.encrypt(bin, 'RSA-OAEP', opts)));
      return toBuf(binToBytes(key.__m.forgeKey.decrypt(bin, 'RSA-OAEP', opts)));
    } catch (e) {
      throw opErr('RSA-OAEP ' + mode + ' failed: ' + (e && e.message ? e.message : String(e)));
    }
  }
  function encrypt(algorithm, key, data) {
    var name = algName(algorithm);
    if (name === 'AES-CBC') return aesCbcOp('encrypt', algorithm, key, data);
    if (name === 'AES-GCM') return aesGcmOp('encrypt', algorithm, key, data);
    if (name === 'RSA-OAEP') return rsaOaepOp('encrypt', algorithm, key, data);
    throw notSupp('encrypt for ' + name + ' not supported');
  }
  function decrypt(algorithm, key, data) {
    var name = algName(algorithm);
    if (name === 'AES-CBC') return aesCbcOp('decrypt', algorithm, key, data);
    if (name === 'AES-GCM') return aesGcmOp('decrypt', algorithm, key, data);
    if (name === 'RSA-OAEP') return rsaOaepOp('decrypt', algorithm, key, data);
    throw notSupp('decrypt for ' + name + ' not supported');
  }

  // ---- sign / verify -------------------------------------------------------
  function sign(algorithm, key, data) {
    var name = algName(algorithm);
    if (name === 'HMAC') {
      if (!LIBS) throw notSupp('noble bundle missing');
      needUsage(key, 'sign');
      needAlg(key, 'HMAC');
      var hn = normHash(key.algorithm.hash || 'SHA-256');
      return toBuf(LIBS.hmac(nobleHash(hn), key.__m.bytes, toU8(data)));
    }
    if (name === 'RSASSA-PKCS1-v1_5') {
      if (!forge) throw notSupp('node-forge missing');
      needUsage(key, 'sign');
      needAlg(key, 'RSASSA-PKCS1-v1_5');
      var h1 = normHash((algorithm && algorithm.hash) || (key.algorithm.hash && key.algorithm.hash.name) || 'SHA-256');
      var md1 = forgeMd(h1);
      md1.update(bytesToBin(toU8(data)));
      return toBuf(binToBytes(key.__m.forgeKey.sign(md1)));
    }
    if (name === 'RSA-PSS') {
      if (!forge) throw notSupp('node-forge missing');
      needUsage(key, 'sign');
      needAlg(key, 'RSA-PSS');
      var h2 = normHash((algorithm && algorithm.hash) || (key.algorithm.hash && key.algorithm.hash.name) || 'SHA-256');
      var md2 = forgeMd(h2);
      md2.update(bytesToBin(toU8(data)));
      var saltLen = algorithm.saltLength != null ? algorithm.saltLength : hashLenBytes(h2);
      var pss = forge.pss.create({ md: forgeMd(h2), mgf: forge.mgf.mgf1.create(forgeMd(h2)), saltLength: saltLen });
      return toBuf(binToBytes(key.__m.forgeKey.sign(md2, pss)));
    }
    if (name === 'ECDSA') {
      if (!LIBS) throw notSupp('noble bundle missing');
      needUsage(key, 'sign');
      needAlg(key, 'ECDSA');
      var h3 = normHash((algorithm && algorithm.hash) || 'SHA-256');
      var digest = hashBytes(h3, data);
      // noble curves 2.x hashes its input by default (prehash: true);
      // we already hashed, so pass { prehash: false } or the signature
      // would be over hash(hash(data)) and no standard verifier accepts it.
      var sig = LIBS.p256.sign(digest, key.__m.priv, { prehash: false });
      // noble curves 2.x returns the 64-byte r||s Uint8Array directly;
      // 1.x returned a Signature object with toCompactRawBytes().
      if (typeof sig.toCompactRawBytes === 'function') sig = sig.toCompactRawBytes();
      return toBuf(sig);
    }
    throw notSupp('sign for ' + name + ' not supported');
  }
  function verify(algorithm, key, signature, data) {
    var name = algName(algorithm);
    if (name === 'HMAC') {
      if (!LIBS) throw notSupp('noble bundle missing');
      needUsage(key, 'verify');
      needAlg(key, 'HMAC');
      var hn = normHash(key.algorithm.hash || 'SHA-256');
      var expected = LIBS.hmac(nobleHash(hn), key.__m.bytes, toU8(data));
      var got = toU8(signature);
      if (got.length !== expected.length) return false;
      var diff = 0;
      for (var i = 0; i < got.length; i++) diff |= got[i] ^ expected[i];
      return diff === 0;
    }
    if (name === 'RSASSA-PKCS1-v1_5') {
      if (!forge) throw notSupp('node-forge missing');
      needUsage(key, 'verify');
      needAlg(key, 'RSASSA-PKCS1-v1_5');
      var h1 = normHash((algorithm && algorithm.hash) || (key.algorithm.hash && key.algorithm.hash.name) || 'SHA-256');
      var digestBin = bytesToBin(hashBytes(h1, data));
      try {
        return !!key.__m.forgeKey.verify(digestBin, bytesToBin(toU8(signature)));
      } catch (e) {
        return false;
      }
    }
    if (name === 'RSA-PSS') {
      if (!forge) throw notSupp('node-forge missing');
      needUsage(key, 'verify');
      needAlg(key, 'RSA-PSS');
      var h2 = normHash((algorithm && algorithm.hash) || (key.algorithm.hash && key.algorithm.hash.name) || 'SHA-256');
      var saltLen = algorithm.saltLength != null ? algorithm.saltLength : hashLenBytes(h2);
      var pss = forge.pss.create({ md: forgeMd(h2), mgf: forge.mgf.mgf1.create(forgeMd(h2)), saltLength: saltLen });
      try {
        return !!key.__m.forgeKey.verify(bytesToBin(hashBytes(h2, data)), bytesToBin(toU8(signature)), pss);
      } catch (e) {
        return false;
      }
    }
    if (name === 'ECDSA') {
      if (!LIBS) throw notSupp('noble bundle missing');
      needUsage(key, 'verify');
      needAlg(key, 'ECDSA');
      var h3 = normHash((algorithm && algorithm.hash) || 'SHA-256');
      var digest = hashBytes(h3, data);
      try {
        return LIBS.p256.verify(toU8(signature), digest, key.__m.pub, { prehash: false });
      } catch (e) {
        return false;
      }
    }
    throw notSupp('verify for ' + name + ' not supported');
  }

  // ---- wrapKey / unwrapKey (RSA-OAEP only; the vault does not use them) ----
  function wrapKey(format, key, wrappingKey, wrapAlgorithm) {
    if (algName(wrapAlgorithm) !== 'RSA-OAEP') throw notSupp('wrapKey only supports RSA-OAEP');
    return Promise.resolve(exportKey(format, key)).then(function (raw) {
      var bytes;
      if (raw instanceof ArrayBuffer) bytes = new Uint8Array(raw);
      else if (raw instanceof Uint8Array) bytes = raw;
      else bytes = new TextEncoder().encode(JSON.stringify(raw));
      return rsaOaepOp('encrypt', wrapAlgorithm, wrappingKey, bytes, 'wrapKey');
    });
  }
  function unwrapKey(format, wrappedKey, unwrappingKey, unwrapAlgorithm, unwrappedKeyAlgorithm, extractable, keyUsages) {
    if (algName(unwrapAlgorithm) !== 'RSA-OAEP') throw notSupp('unwrapKey only supports RSA-OAEP');
    return Promise.resolve(rsaOaepOp('decrypt', unwrapAlgorithm, unwrappingKey, wrappedKey, 'unwrapKey')).then(function (raw) {
      return importKey(format, raw, unwrappedKeyAlgorithm, extractable, keyUsages);
    });
  }

  // ---- digest (only if the native one is missing; Dopame has it) ---------
  function digest(algorithm, data) {
    var name = normHash(algorithm);
    return toBuf(hashBytes(name, data));
  }

  // ---- install -------------------------------------------------------------
  function asyncWrap(fn) {
    return function () {
      var args = arguments;
      return Promise.resolve().then(function () { return fn.apply(null, args); });
    };
  }
  function installMethod(subtle, name, fn) {
    if (typeof subtle[name] === 'function') return 'native';
    var installed = false;
    try { subtle[name] = fn; installed = typeof subtle[name] === 'function'; } catch (e) {}
    if (!installed) {
      try {
        Object.defineProperty(subtle, name, { value: fn, writable: true, configurable: true });
        installed = typeof subtle[name] === 'function';
      } catch (e) {}
    }
    return installed ? 'polyfilled' : 'failed';
  }

  var status = { ua: 'unknown', subtle: {}, libs: !!LIBS, forge: !!forge };
  try {
    var cryptoObj = globalThis.crypto;
    if (!cryptoObj) {
      status.subtle = 'no crypto object';
    } else {
      var subtle = cryptoObj.subtle;
      if (!subtle) {
        // No SubtleCrypto at all: create one and try to attach it.
        subtle = {};
        try {
          Object.defineProperty(cryptoObj, 'subtle', { value: subtle, writable: true, configurable: true });
        } catch (e) {
          status.subtle = 'cannot attach subtle: ' + String(e && e.message ? e.message : e);
          subtle = null;
        }
      }
      if (subtle) {
        var methods = {
          digest: digest,
          importKey: importKey,
          exportKey: exportKey,
          generateKey: generateKey,
          deriveBits: deriveBits,
          deriveKey: deriveKey,
          encrypt: encrypt,
          decrypt: decrypt,
          sign: sign,
          verify: verify,
          wrapKey: wrapKey,
          unwrapKey: unwrapKey
        };
        var names = Object.keys(methods);
        for (var i = 0; i < names.length; i++) {
          var m = names[i];
          // generateKey already returns a Promise for RSA; the async wrapper
          // adopts it, so every method is uniformly async.
          status.subtle[m] = installMethod(subtle, m, asyncWrap(methods[m]));
        }
      }
    }
  } catch (e) {
    try { console.error('[vaultwarden] crypto shim install failed: ' + String(e && e.message ? e.message : e)); } catch (e2) {}
  }
  try {
    status.ua = (typeof navigator !== 'undefined' && navigator.userAgent) ? navigator.userAgent.slice(0, 40) : 'empty';
    globalThis.__vaultwardenCryptoShim = status;
    console.info('[vaultwarden] crypto shim: ' + JSON.stringify(status));
  } catch (e) {}
})();
