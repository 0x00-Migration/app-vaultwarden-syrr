# Butler actions: handlers (wired on acdev 1.2.3)

The 6 actions are declared in `acde.config.jsonc` (`actions`) and their
handlers are implemented in `public/dopame/bridge.js`. The 1.2.3 SDK
provides the action module (`acde:actions`), so the bridge is registered
at page load: `src/server.ts` injects a loader snippet right after the
bridge tag in `injectPageScripts()`, which imports the module and calls
`bridge.register(mod)`. (On 0.1.3 the module did not exist, so the
handlers were parked on `window.__dopameBridge` and `acdev check`
rejected any import of a module the platform did not provide; the bridge
therefore never names the action module itself.)

The loader snippet (as injected by `src/server.ts`):

```js
// Loader snippet: registers the parked bridge handlers with the Butler
// action system. Live on acdev 1.2.3, which ships the action module.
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
