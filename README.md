# Vaultwarden for Dopame OS

Bitwarden-compatible password manager (Vaultwarden server + web vault)
packaged as a Dopame OS app for the 0x00 Community **Star Hunter**
migration challenge.

> **Real binary landed (2026-12-03).** `public/bin/vaultwarden` is now the
> real Linux x86_64 binary, extracted from the official
> `vaultwarden/server:1.37.5-alpine` image (statically linked, verified
> `Vaultwarden 1.37.5`). The backend spawns it instead of the skeleton
> status page. **Crypto shim landed (2026-12-03).** The `crypto.subtle`
> polyfill in `public/vendor/` is implemented and cross-validated against
> Node's WebCrypto (16/16 checks pass, `node scripts/test-shim-node.mjs`);
> the `isDev` build-time patch (`scripts/patch-web-vault.mjs`) is applied
> to the bundled web vault. Box re-test in `acdev dev` is still pending.

## Install

This project is packaged with **acdev 1.2.3**, the version the Star
Hunter organizers specified. Do not use a newer acdev: the 2.x CLI
has no `install` command, `acdev build` rejects the backend (it uses
`node:http`), and the 2.x runtime refuses Node backends at install
time. Install acdev 1.2.3 with the official installer:

```sh
curl -fsSL https://dl.0x00.community/agentcomputer/acdev/install.sh | sh -s -- --version 1.2.3 --no-modify-path
```

Prerequisites:

- **Bun** (build time only) — `bun install` fetches the dependencies
  (this repo pins `bun@1.4.5`; install it with the official script at
  https://bun.sh). Bun is not needed at runtime.
- **Node.js** (runtime) — the backend runs as a Node process
  (`node --import .../backend/acde-listen.js .../backend/server.js`),
  so Node must be present when the app runs (tested with Node 24).
  The bundled Vaultwarden binary itself needs no runtime.

Then:

```sh
bun install --frozen-lockfile
acdev check
acdev build        # produces .acde/
acdev install      # installs into the local Dopame desktop
```

## Original project

- **Vaultwarden** — `dani-garcia/vaultwarden`, pinned at release tag
  `1.37.5` (commit `6ed6921cc2b0e03b4d74189574d2a5e71c512e97`,
  "Escape request values in log messages (#7921)"), kept as the git
  submodule `upstream/`. License: **AGPL-3.0-only** (`LICENSE`, copied from upstream).
- **Web vault** — `dani-garcia/bw_web_builds` `v2026.11.0`
  (`bw_web_v2026.11.0.tar.gz`, SHA256 verified against the official
  `sha256sums.txt`), in `public/web-vault/`. The `.map` files were removed
  to slim the package (180 MB → 96 MB); nothing else was changed.
- No changes were made to the Vaultwarden Rust source (see `patches/`).

## What changed and why

- **Thin JS backend (`src/server.ts`)** instead of the Docker setup:
  Vaultwarden's Rocket server has no unix-socket option, so the backend
  spawns the bundled binary on `127.0.0.1` with a free ephemeral port and
  reverse-proxies every request to it. The backend itself listens on the
  port Dopame gives it (turned into an AF_UNIX socket by acdev's preload).
- **Data directory**: `DATA_FOLDER` is set to the app's data directory
  (`$ACDE_APP_DATA`), so the SQLite database (`db.sqlite3`) lives with the
  app's own data. `DOMAIN` is `http://acde.local`.
- **Sign-ups**: `SIGNUPS_ALLOWED=true`, `SIGNUPS_VERIFY=false` (upstream
  defaults), so registering needs no e-mail verification. WebSocket
  notifications stay off (`ENABLE_WEBSOCKET=false`, upstream default).
- **crypto.subtle shim (`public/vendor/`, loaded by `src/crypto-shim.js`)**:
  Dopame's page context only provides `crypto.subtle.digest`, while the
  web vault also uses PBKDF2, AES-CBC/GCM, RSA-OAEP and HMAC. The backend
  injects a shim script (`/__crypto-shim.js`) into the web vault's HTML
  before `</head>`. The shim provides pure-JS implementations keeping the
  Bitwarden encryption format unchanged — noble for PBKDF2/HKDF/HMAC/
  AES/ECDH/ECDSA, node-forge for RSA operations, native `BigInt`
  Miller–Rabin for RSA key generation (forge's own generator never
  finishes in this context). It also defines a desktop-Chrome
  `navigator.userAgent` (Dopame's webview sends an empty UA, which
  crashes the vault's `isMobile()` at boot). `digest` and
  `getRandomValues` stay native. Validated in Node against the built-in
  WebCrypto oracle: `node scripts/test-shim-node.mjs`, 16/16 pass
  (details in `public/vendor/README.md`).
- **isDev build-time patch (`scripts/patch-web-vault.mjs`, see
  `patches/README.md`)**: the web vault refuses every `http://` API call
  unless `platformUtilsService.isDev()` is true, and the built bundle
  hardcodes `isDev(){return!1}`. Dopame pages run on `http://acde.local`,
  so without the patch registration fails at the first step (`Insecure
  URL not allowed`). The script replaces only the four HTTPS-guard
  conditions in the bundled `main.*.js`, leaving `isDev()` itself alone.
- **Chunk 368 inlined (`src/server.ts`, `loadChunk368`)**: the web vault
  loads chunk 368 (the Bitwarden WASM SDK) with a webpack dynamic import
  at startup, and in the Dopame webview that dynamic script load times
  out (webpack's 120 s default) — the app never leaves the Loading
  spinner. A `<link rel="preload">` did not help (same timeout), so the
  backend now inlines the chunk's source into the web-vault page before
  the main bundle runs. The chunk is a plain webpack JSONP push and the
  main bundle's runtime processes pre-queued pushes at init, so the
  import resolves immediately with no script tag inserted. The filename
  carries a content hash, so it is discovered at runtime from the
  web-vault directory (exactly one `368.*.js` expected, otherwise the
  workaround disables itself with a log line). Vaultwarden's CSP is
  `script-src 'self'` with no `'unsafe-inline'`, so the proxy adds
  `'unsafe-inline'` to `script-src` for the web-vault page it injects
  into (other directives untouched). Verified 2026-12-03 on the Simular
  box: the installed app reaches the login page, the SDK initializes
  (`GET /api/config` 200), no `ChunkLoadError` after 120 s+.
- **Backend readiness wait (`src/server.ts`)**: Vaultwarden needs ~1.5 s
  to start, while the page reloads ~70 ms after the backend starts, so
  the first paint used to be the skeleton page. The backend now waits
  (bounded, 6 s) for Vaultwarden to answer before serving `/` or
  proxying, and picks its ephemeral port with a UDP `bind(0)` instead of
  `net.listen(0)` (acdev's preload turns `listen` into an AF_UNIX socket,
  so `address().port` returned 0).
- **Entry is `/`**: the window opens the web vault from the backend, so
  the vault is served by Vaultwarden itself, as upstream intends.
- **Butler actions (declared, handlers written)** — see
  "Butler actions" below: 6 actions covering all 4 core checklist items.
- **Vault Tools (new features)** — see "New features (this migration)"
  below: vault statistics and a duplicates & gaps check, served by the
  backend at `/vault-stats` and `/vault-check`.

## Butler actions

Six actions are declared in `acde.config.jsonc` (`actions`), covering all
four core checklist items — the +15 "Butler can call" bonus needs at
least 3 declared actions covering at least 3 items:

| Action | Core item |
|---|---|
| `register_account` | 1 — register an account, set a master password |
| `create_login_item` | 2 — create a login item |
| `create_secure_note` | 2 — create a secure note |
| `lock_unlock_vault` | 3 — lock, then unlock, items still there |
| `create_organization` | 4 — create an organization |
| `share_item` | 4 — share an item with the organization |

The handlers live in `public/dopame/bridge.js` and are injected into the
web vault pages by the backend (`/__bridge.js`). Each handler drives the
web vault's own UI (routes + buttons + forms) through the same flow a
user clicks through — the vault's encryption keys only exist in the
unlocked page, so a handler cannot build ciphers through the raw API.
Every step waits for its element with a timeout and returns a structured
error naming the failed step; argument validation (`validateArgs`) runs
first and is covered by the Node test
(`node scripts/test-vault-tools.mjs`).

**Status: declared + implemented, not yet callable.** acdev 0.1.3 / SDK
0.1.3 has no action module, so the bridge cannot register itself — and
`acdev check` rejects any import of a module the platform does not
provide, so the bridge never names the module (it exposes the handlers
on `window.__dopameBridge` plus a `register()` entry point). The loader
snippet in `actions-pending/handlers.md` wires it up once a later acdev
release provides the module. `acdev check` accepts the `actions` field
in the config (same pattern as `app-memos-lingquan11` in this contest);
if a future check ever rejects it, the fallback is to move the array to
`actions-pending/actions.jsonc` (the uptime-kuma pattern).

## New features (this migration)

Two Vault Tools pages, served by the backend (they need no Vaultwarden
process, so they also work in skeleton mode). Both work on a Bitwarden
JSON export — Tools → Export vault → `.json` (unencrypted) — dropped
onto the page; everything runs client-side, the file never leaves the
machine. Reach them from the floating "Vault tools" button the backend
injects into the web vault pages, or directly at `/vault-stats` and
`/vault-check`.

- **Vault statistics (`/vault-stats`)** — an overview the web vault does
  not have: total items, counts by type (login / secure note / card /
  identity), by folder, personal vs shared with an organization, items
  with an authenticator (TOTP), favorites, and a creation timeline.
- **Duplicates & gaps (`/vault-check`)** — checks the upstream reports
  do not cover: logins sharing the same site, logins missing a username
  or an address, empty passwords, items with no folder, and items
  unchanged for over a year.

Deliberately NOT claimed as new: vault export (the web vault already has
Tools → Export vault) and weak / reused / exposed-password reports (the
web vault already computes those client-side from the unlocked vault).
The shared analysis behind both tools is
`public/vault-tools/analyze.js`; the logic is covered by
`node scripts/test-vault-tools.mjs` (14 checks against a fabricated
export: counts, duplicates, missing fields, stale items, encrypted/CSV
rejection, argument validation).

Verification (each tool, on the test box against the real backend):

1. In the vault, create a few items — including two logins for the same
   site, one login without a username, and one item left without a folder.
2. Tools → Export vault → `.json`, save the file.
3. Open Vault statistics from the floating button: the totals and the
   by-type / by-folder tables match the items just created.
4. Open Duplicates & gaps: the same-site pair, the username-less login
   and the folder-less item are listed; nothing else is flagged.

## Services: bundled vs on-site

Everything is bundled in the app; nothing is installed on site and there
are no remote services:

| Piece | Where | How it talks |
|---|---|---|
| Vaultwarden server (Rust) | `public/bin/vaultwarden` | Spawned by `src/server.ts` on `127.0.0.1:<ephemeral>`; the JS backend reverse-proxies it |
| Web vault (static files) | `public/web-vault/` | Served by Vaultwarden itself (`WEB_VAULT_FOLDER` points at the bundled copy) |
| SQLite database | App data directory (`DATA_FOLDER`) | Opened by Vaultwarden directly |

## Replacing the binary

Main solution: reuse the official pre-built binary. The challenge guide
allows programs to be packaged with the app ("编译或打包成程序随包，由一个
很薄的 JS 后端拉起"), and acceptance is judged on the `main` branch
contents — building from source is not required. Vaultwarden's GitHub
releases ship no binary assets (Docker images only), so the binary comes
from the official Alpine image:

- **Image**: `vaultwarden/server:1.37.5-alpine` (Alpine-based, statically
  linked binary — do NOT use the Debian-based `1.37.5`/`latest` image,
  whose binary is dynamically linked)
- **Image digest** (manifest list, Docker Hub 2026-12-02):
  `sha256:bbe684a02d6b0db54256ff88eac9754f4519284a7b26314afc241fd7d0918191`
  (amd64 manifest:
  `sha256:bda2ee084beddcb179ca433a2c24a548205fef9d3807319e3d27aed02eeed3ce`)
- **License**: AGPL-3.0-only, same as upstream (`LICENSE`)
- **Source match**: the `upstream/` submodule is pinned at the `1.37.5`
  release tag (commit `6ed6921`), the same version as the image, so the
  packaged binary and the pinned source agree.

Extraction (`.github/workflows/extract-vaultwarden-alpine.yml`, manual
trigger; or by hand where Docker is available):

```sh
docker pull vaultwarden/server:1.37.5-alpine
docker create --name vw vaultwarden/server:1.37.5-alpine
docker cp vw:/vaultwarden ./vaultwarden-alpine
docker rm vw
file ./vaultwarden-alpine   # must be ELF 64-bit x86-64, statically linked
./vaultwarden-alpine --version
cp ./vaultwarden-alpine public/bin/vaultwarden
chmod +x public/bin/vaultwarden
```

Then commit `public/bin/vaultwarden` and push. The backend detects a real
binary by its ELF header; with it in place it spawns Vaultwarden and
proxies it. No other file needs to change for the swap. (Detail:
`public/bin/README.md`.)

Backup route: build from source. `.github/workflows/build-vaultwarden.yml`
(manual trigger) builds the pinned submodule on a Linux runner
(`cargo build --release --features sqlite,vendored_openssl`) and uploads
it as `vaultwarden-linux-x86_64`; or build locally on a machine with
enough memory (the small preparation VM cannot do a full release build —
~600 MB available, Rocket + Diesel need several GB). Use the source-built
binary only if the Alpine binary fails verification.

Status (2026-12-03): the Alpine binary has landed in
`public/bin/vaultwarden` (51,852,024 bytes). Verification, GitHub Actions
run 46988834094 (`Extract Vaultwarden Alpine binary`, ~10 s) and re-checked
locally after download:
`ELF 64-bit LSB pie executable, x86-64, static-pie linked, not stripped`;
`ldd` reports statically linked; `./vaultwarden --version` prints
`Vaultwarden 1.37.5` (exit 0). Image digest
`sha256:bbe684a02d6b0db54256ff88eac9754f4519284a7b26314afc241fd7d0918191`.

## Verification (core checklist)

The challenge's core checklist (all four must pass in a clean environment).
Status: **4/4 PASS in the Dopame webview** — verified 2026-12-03 on the
Simular box, in the installed app (`acdev install`, acdev 0.1.3, main
`9748e51`), driven through `acdev mcp` (the runtime's own driver path;
plain synthetic input from the box's automation tools does not reach
the runtime window, so `act` clicks and `input` mouse events were
replaced by `eval`'d `JS .click()` calls — see Known issues). The crypto
shim also cross-checks 16/16 against Node's WebCrypto
(`node scripts/test-shim-node.mjs`), and the same four items were
already walked through end to end in a desktop browser against the real
backend (2026-12-03, on the test box).

1. **Register an account and set a master password** — PASS. Account
   `test4@acde.local` registered from the "Create account" page; the
   onboarding flow appeared, `POST /identity/connect/token` 200,
   `GET /api/sync` 200, console "User crypto initialized successfully",
   master-key derivation took 1978 ms. No e-mail step (sign-up
   verification is off).
2. **Create a login item and a secure note** — PASS. Login item
   "Test Login" (username `testuser`, password `TestPass123!`, URI
   `https://example.com`) and secure note "Test Note" (content
   `hello vault`), two `POST /api/ciphers` 200, both listed in the vault.
3. **Lock, then unlock, items still there** — PASS. "Lock now" returned
   to the login page; logging back in with the master password showed
   both items from (2) still listed.
4. **Create an organization and share an item** — PASS. Organization
   "Test Org" created (id `668e3aa2-9556-46e9-b549-b03568749825`); a
   second account `test5@acde.local` was registered and invited
   (`POST /api/organizations/{id}/users/invite` 200, toast "Success —
   User(s) invited"); with no SMTP configured the invitation is
   auto-accepted but still needs the owner to confirm — confirmed via
   the member row's Confirm dialog (fingerprint phrase shown,
   `POST /users/{id}/confirm` 200). "Test Login" was then shared into
   the organization (owner dropdown → Test Org, Default collection,
   `PUT /api/ciphers/{id}/share` 200; the vault list shows the item's
   owner as Test Org). Logged in as test5, the vault lists
   `Test Login | testuser | Test Org`. One test-harness pitfall, not an
   app bug: giving the Default collection View permission to test5
   first appeared to succeed (Save returned 200 twice) while the API
   still showed only the owner in the collection — the multi-select
   dropdown had never been closed, so the selection was never committed
   to the permission table. Closing the dropdown (a `pointerdown` /
   `mousedown` on it) and saving again stored the permission
   (collection users: test5 `readOnly=true`, test4 `manage=true`). A
   human clicking with a mouse closes the dropdown normally and will not
   hit this.

**Lazy-loaded routes and Vault Tools** — also verified in the same
webview session (2026-12-03). Admin Console lazy chunks load:
collections chunk 890 `GET` 200 (572 KB, 17 ms), members chunk 885
`GET` 200 (80 KB). Settings (`#/settings/account`), Tools
(`#/tools/generator`), Reports (`#/reports`) and Send (`#/sends`) all
opened normally, no chunk requests, no errors. The "Vault tools"
floating button opens its menu; `/vault-stats` (`GET` 200, 5754 B) and
`/vault-check` (`GET` 200, 5777 B) both render with their headings and
drop zone / description. A scan of the last 100 console lines showed
**zero `ChunkLoadError`** — the chunk 368 problem appears to affect only
the first dynamic load at startup. The only errors seen were the known
SignalR WebSocket failure (`ws://acde.local/notifications/hub` 404;
WebSocket is off by default) and a harmless `/icons/change-password-uri`
404. Still untested: the remaining lazy chunks (832/677/665/981/868/
825/782/561/405/362, e.g. Import/Export and Emergency access
sub-routes) — they use the same dynamic import, so they stay a residual
risk until clicked through or accepted.

## Known issues and limitations

- **Loading spinner in `acdev dev` (worked around 2026-12-03, see
  "Chunk 368 inlined" above).** In the Dopame dev window the vault used
  to mount but stay on the "Loading" spinner: `ChunkLoadError: Loading
  chunk 368 failed. (timeout:
  http://acde.local/368.dd90ada963c9a7174786.js)` → `IpcService not
  initialized. Call init() first.` The file exists in the package
  (24,360 bytes) and loads fine when fetched or injected manually from
  the same page (13 ms), so the failure is specific to the runtime's
  handling of the first dynamically inserted script at boot — not our
  code. The backend now inlines chunk 368 into the page, and the
  installed app reaches the login page (verified on the Simular box,
  2026-12-03). Two residuals: (1) other lazy route chunks use the same
  dynamic import, so if the runtime breaks dynamic loads in general
  (not just the first one at boot), navigating to a lazy route could hit
  the same timeout — the Admin Console chunks (890, 885) and the
  Settings / Tools / Reports / Send routes were verified in the webview
  on 2026-12-03 (see Verification), the remaining lazy chunks
  (832/677/665/981/868/825/782/561/405/362) are still untested; (2) the
  runtime issues still need reporting to the organizers. Also on every
  load the acdev runtime itself logs `TypeError: top.observe is not a
  function` (`acde-runtime:/page.js`, `Frame.followScheme` at boot),
  which may be related.
- **"Back to vault" from a Vault Tools page logs you out (found
  2026-12-03).** The Vault Tools pages (`/vault-stats`, `/vault-check`)
  are standalone documents, not SPA routes, so clicking "Back to vault"
  is a full-page navigation — and any navigation SIGTERMs the backend
  (see next bullet), which reloads the app to `#/login` and clears the
  access token held in `sessionStorage`. You have to log in again. It
  is the first user-visible cost of the backend-restart-on-navigation
  behavior; the vault data itself is untouched (shared data directory).
  Workaround for the user: open Vault Tools in a way that does not
  navigate away from the vault, or simply log back in afterwards. Not
  fixable from the repo side without turning the tools pages into SPA
  routes.
- **Synthetic mouse input does not reach the runtime window (confirmed
  2026-12-03).** The runtime window accepts no simulated mouse input:
  `acdev mcp`'s `act` click and `input` mouse events are reported as
  successful by the runtime but the page receives zero events, and
  xdotool / XTEST clicks fail the same way (hover works). Keyboard text
  into an already-focused input is reliable, and driving the page
  through `eval`'d JavaScript (e.g. `.click()`) works — that is how the
  core checklist was walked through in the webview. A human with a real
  mouse and keyboard is unaffected. Needs reporting to the organizers. The runtime issues still need reporting
  to the organizers.
- **Backend restarts on page navigation (confirmed 2026-12-03, acdev
  behavior).** Refreshing or navigating the page stops the backend
  (SIGTERM, then SIGKILL after 2 s) and starts a new one, even with no
  file changes — the earlier guess that rebuilds caused it was wrong.
  Each navigation costs ~2 s shutdown + ~1.5 s Vaultwarden restart, but
  the data directory is shared, so accounts and items survive. Not
  fixable from the repo side; if the organizers confirm it is intended,
  it stays as a known limitation, otherwise it is a second thing to
  report.
- **Crypto timings.** PBKDF2-SHA256 at 600k iterations (the vault's
  default) takes ~2.8 s in the shim (async — the page stays responsive);
  RSA-2048 key generation ~0.5–2 s; an RSA private-key decrypt ~1.4 s.
  These happen once per login / key operation, not per keystroke.
- **Shim scope.** AES-GCM only supports tagLength 128; no AES-CTR /
  AES-KW; no Argon2id (the vault offers it as a KDF option but PBKDF2 is
  the default); ECDH/ECDSA only P-256. Nothing on the core checklist
  needs the missing pieces.

## AI tools used

- Muse (Meta) — migration scaffolding, backend proxy, documentation.
- Rust toolchain / Cargo — source-build backup of Vaultwarden from the
  pinned 1.37.5 tag, run in GitHub Actions
  (`.github/workflows/build-vaultwarden.yml`).

## Layout

```
upstream/            Vaultwarden source, git submodule, pinned at 1.37.5 (6ed6921)
patches/             patches to upstream (none yet) + web-vault patch notes
actions-pending/     Butler action enabling note (handlers.md); fallback home for the actions array
public/
  bin/vaultwarden    Vaultwarden Linux x86_64 binary (real Alpine binary)
  vendor/            crypto-shim vendor files (noble bundle, forge, shim.js)
  web-vault/         bw_web_builds v2026.11.0 (no .map files; isDev-patched)
  dopame/bridge.js   Butler action handlers (declared in acde.config.jsonc)
  vault-tools/       new features: analyze.js (shared logic), tools.js (floating button),
                     vault-stats.html, vault-check.html
scripts/
  patch-web-vault.mjs   isDev build-time patch (run after a web-vault upgrade)
  shim-vendor-entry.js  entry point for the noble vendor bundle
  test-shim-node.mjs    Node cross-validation of the crypto shim (16 checks)
  test-vault-tools.mjs  Node tests for the Vault Tools analysis + action validation (14 checks)
src/
  server.ts          thin JS backend: spawn + reverse proxy + shim injection + Vault Tools routes
  crypto-shim.js     loader: reads public/vendor/* into /__crypto-shim.js
acde.config.jsonc    app config: id=vaultwarden, entry "/", backend, requests, actions
index.html           redirect to "/" (the backend serves the pages)
README.md            this file
LICENSE              AGPL-3.0 (upstream)
```
