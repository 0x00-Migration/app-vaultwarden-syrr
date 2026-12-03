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

What the handlers do: each one drives the web vault's own UI (real
navigation links + buttons + menu items + forms) through the same flows
a user clicks through, because the vault's encryption keys only exist in
the unlocked page — a handler cannot build ciphers through the raw API.
Navigation never sets location.hash directly (the Dopame webview does
not route on a programmatic hash change); it clicks a real link (a
routerLink anchor) or the UI control that triggers the route. Menu items
(the Add menu's types, the account menu's Lock) are [role="menuitem"],
not <button>s. Some controls are <a> links, not buttons — the
setup-extension dialog's "Skip to web app" is one — so links are clicked
with clickLink, not clickButton. The Add dialogs' confirm button is
"Save" (the create-organization form uses "Submit"); the Add menu's
secure-note item is called "Note", not "Secure note". A create call
only reports success once there is creation evidence — the new item in
the vault list, or the route showing the new item's view page
(#/vault?action=view&itemId=...) — because Bitwarden opens the new
item's View dialog right after Save, so "no dialog open" can never be
true (round-5 re-test: the old check waited for that and timed out
even on success); a dialog left open by a failed call is closed
(best-effort, via its Cancel button or its aria-label="Close" icon
button — the View dialog's close is an icon button with empty text,
and a synthetic Escape does not close CDK dialogs here) so the next
call does not stack on a stale one. Sharing is Edit ->
Owner (the view dialog has no Share button): the handler waits for the
cipher list to load before looking for the item, clicks the item-name
button inside the row (the <tr> itself is not clickable — clicking it
only selects the row), and Owner/Collection are bit-select (ng-select)
dropdowns whose options are [role="option"] inside the panel appended
to <body> — the lookup is scoped to the panel, never a page-wide
button/menuitem search (which would match e.g. the sidebar vault
filter) — and the panel only opens on mousedown, so the dropdown is
opened by dispatching mousedown (+ mouseup/click) on the INNER
.ng-select-container (the handler lives there, not on the outer
.ng-select wrapper). An option is NOT selected with a synthetic
mousedown/click on it (round-5 re-test: the panel opens on synthetic
mousedown, but the option's synthetic mousedown never triggers
selection); options are selected with the keyboard instead — ArrowDown
moves the mark to the next option, Enter selects the marked one (the
ng-select-native mechanism, from the vendor bundle). If the marked
option is already selected, Enter is skipped: in a multi-select Enter
toggles, so pressing it would deselect the option — changing the Owner
auto-selects the org's "Default collection", so the Collection option
is already selected when the bridge reaches it (round-8 re-test: the
chip count went 0 -> 1 right after the Owner Enter, and a second Enter
turned aria-selected back to false). The input the keys
go to is re-resolved from the live DOM before every key, because the
ng-select re-renders (replacing its search input) when its options data
resolves — e.g. the Collection field re-renders when the Owner changes,
since its available collections depend on the Owner — so an input
captured before the data resolves goes stale (isConnected === false)
and keys sent to it have no effect (round-7 re-test: the stored
Collections input was disconnected after the Owner change while the
live one was a different element, and Enter on the detached input did
nothing, while the same keyboard logic on the live input selected the
option). After Enter the
selection is verified, not assumed: a single-select choice closes the
panel, while a multi-select choice (e.g. Collection) leaves the panel
open by design — the check accepts either a closed panel or the option
showing aria-selected=true, and the panel is then closed explicitly
with Escape (best effort) if it is still open (round-6 re-test: the
old "wait for panel to close" timed out on the multi-select Collections
dropdown even though Enter had already selected the option). After saving, the
share handler verifies the Edit dialog closed and the vault list row
shows the organization — it does not return true on a sleep (round-5
re-test: Save was blocked by "Input is required." yet the action
reported success). Lock opens the account menu first (the
top-nav avatar button), then clicks its "Lock now" menuitem and
returns synchronously, with zero awaits, immediately after the click:
the backend restart (~284ms after the click) kills the in-flight
action call, and the runtime's answer delivery takes ~285ms from
handler return, so the answer only crosses the restart if the handler
returns as early as possible (round-7 re-test: the handler returned
within ~50ms of the click, but the answer was only ready 335ms after
the click, 50ms after the backend had already exited, "vaultwarden
closed before it answered"). The lock always takes effect, so a return
without a confirmed navigation is still a real lock; a lock that did
not take effect is caught downstream by unlock reporting
alreadyUnlocked: true. If even the synchronous return still loses, the
answer inherently cannot cross the restart the lock itself triggers —
a runtime limitation, not a bridge bug. Locking triggers a backend restart and a full
page reload to #/login (not #/lock), so unlock re-logs in from the
login page (email — usually pre-filled by the web vault, or the
optional `email` arg — + master password) when that is where the page
lands, and also handles the #/lock page directly; the login page itself is two-step (email -> "Continue"
-> master password), so unlock clicks "Continue" first and waits for
the password field to become visible (in the email step the password
field and "Log in" button are in the DOM but invisible, so
filling/clicking them is a no-op). Unlock reports `alreadyUnlocked: true` when the vault was
already unlocked (so a caller can tell no lock->unlock round trip
happened). Note: calling unlock immediately after lock can be cut off
by the backend restart itself (the handler's page is destroyed
mid-call) — the caller must wait for the restart to settle before
invoking unlock; no handler code can survive that. Register is a two-step flow — step 1 (#/signup) takes Email +
Name + "Continue", step 2 (#/finish-signup) takes the master password +
confirmation, and register unchecks "Check known data breaches" before
submitting (its external check fails in the sandbox and blocks
registration) — and after registration it dismisses the #/setup-extension
page ("Add it later" -> "Skip to web app") and the first-visit "You're
in! Welcome to Bitwarden" tour (Skip), returning only once #/vault is
showing. Every step waits for its element with a timeout and returns a
structured error naming the failed step
(`{ ok: false, error: { code, message } }`); a successful call returns
`{ ok: true, output: {...} }`. Argument validation (`validateArgs`) runs
first, both in the handlers and in the Node test
(`node scripts/test-vault-tools.mjs`).

Open item (not a handler bug, no change made): the round-3 box re-test
found two same-named organizations in the DB after a single
create_organization call (suspected double-submit). The handler clicks
Submit exactly once, the Bitwarden form submit is a single async call,
and the bridge loader runs once per document load, so no handler-level
mechanism could be confirmed from the repo/bundle — it may be a test
harness artifact (the action invoked twice) or a form-level double POST
the compiled bundle does not reveal. It does not block the action (it
reports PASS and creates the organization); left unresolved pending a
box-side reproduction with request logging.

Fallback if a future `acdev check` ever rejects the `actions` field in
the config: copy the array from `acde.config.jsonc` into
`actions-pending/actions.jsonc` and drop the field from the config (the
uptime-kuma pattern); the handlers in `public/dopame/bridge.js` stay
where they are.
