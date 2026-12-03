# Butler actions: enabling the handlers (pending next acdev)

The 6 actions are declared in `acde.config.jsonc` (`actions`) and their
handlers are implemented in `public/dopame/bridge.js`. The 0.1.3 SDK has
no action module yet, so the bridge cannot register itself: `acdev check`
scans `public/dopame/bridge.js` and rejects any import of a module the
platform does not provide. The bridge therefore exposes its handlers on
`window.__dopameBridge` plus a `register()` entry point, and never names
the action module.

Once a later acdev release provides the action module, wire it up with
this loader snippet (in the page, after the bridge is loaded — e.g. add it
to the script injection in `src/server.ts` next to the bridge tag, or load
it as a second injected script):

```js
// Loader snippet: registers the parked bridge handlers with the Butler
// action system. Only add this once acdev ships the action module.
(async function () {
  try {
    var mod = await import('acde:actions');
    var bridge = window.__dopameBridge;
    if (!bridge) throw new Error('bridge not loaded');
    bridge.register(mod);
  } catch (e) {
    console.log('[vaultwarden] bridge loader: action module unavailable (' + e.message + ')');
  }
})();
```

What the handlers do: each one drives the web vault's own UI (routes +
buttons + forms) through the same flows a user clicks through, because
the vault's encryption keys only exist in the unlocked page — a handler
cannot build ciphers through the raw API. Every step waits for its
element with a timeout and returns a structured error naming the failed
step (`{ ok: false, error: { code, message } }`); a successful call
returns `{ ok: true, output: {...} }`. Argument validation
(`validateArgs`) runs first, both in the handlers and in the Node test
(`node scripts/test-vault-tools.mjs`).

Fallback if a future `acdev check` ever rejects the `actions` field in
the config: copy the array from `acde.config.jsonc` into
`actions-pending/actions.jsonc` and drop the field from the config (the
uptime-kuma pattern); the handlers in `public/dopame/bridge.js` stay
where they are.
