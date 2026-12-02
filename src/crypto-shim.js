// Placeholder for the crypto.subtle polyfill (implemented in the next step).
//
// Dopame's page context only provides crypto.subtle.digest. The Bitwarden
// web vault also needs PBKDF2, AES-CBC/GCM, RSA-OAEP and HMAC, so the real
// shim will provide pure-JS implementations of those while keeping the
// Bitwarden encryption format unchanged (the server only accepts that
// format). This placeholder deliberately defines nothing, so the page keeps
// working wherever it does not need those algorithms.
//
// The shim is served by the backend at /__crypto-shim.js and injected into
// the web vault's HTML by src/server.ts. The string below is the exact
// script content sent to the page.
export const CRYPTO_SHIM_SOURCE = `
// vaultwarden crypto shim: placeholder (skeleton build).
// crypto.subtle here only provides digest; PBKDF2/AES/RSA support comes next.
console.warn('[vaultwarden] crypto.subtle shim is a placeholder; vault crypto is not available yet.');
`;
