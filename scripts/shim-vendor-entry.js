// Entry point for the noble vendor bundle (built at author time, committed
// to public/vendor/noble.bundle.js). Only the primitives the crypto shim
// needs are exported here, so the bundle stays small.
import { gcm, cbc } from '@noble/ciphers/aes.js';
import { pbkdf2, pbkdf2Async } from '@noble/hashes/pbkdf2.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { hmac } from '@noble/hashes/hmac.js';
import { sha256, sha384, sha512 } from '@noble/hashes/sha2.js';
import { sha1 } from '@noble/hashes/legacy.js';
import { p256 } from '@noble/curves/nist.js';

globalThis.__vaultwardenCryptoLibs = {
  aesGcm: gcm,
  aesCbc: cbc,
  pbkdf2,
  pbkdf2Async,
  hkdf,
  hmac,
  sha1,
  sha256,
  sha384,
  sha512,
  p256,
};
