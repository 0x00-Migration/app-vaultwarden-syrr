# Vaultwarden for Dopame OS

Bitwarden-compatible password manager (Vaultwarden server + web vault)
packaged as a Dopame OS app for the 0x00 Community **Star Hunter**
migration challenge.

> **Skeleton build (2026-12-02).** This commit is the lifeline skeleton:
> it wires up the whole app shape and passes `acdev check` / `acdev build`,
> but `public/bin/vaultwarden` is still a placeholder text file, so the app
> runs in skeleton mode (status page instead of the vault) until a real
> binary is dropped in. See [Replacing the binary](#replacing-the-binary).
> The crypto.subtle shim is also still a placeholder
> (`src/crypto-shim.js`).

## Original project

- **Vaultwarden** — `dani-garcia/vaultwarden`, pinned commit
  `2b31cea14776d398dffe37056c27d22393a31eb9` (2026-12-01, "Add the shared
  folder routes of the cipher API (#8025)"), kept as the git submodule
  `upstream/`. License: **AGPL-3.0-only** (`LICENSE`, copied from upstream).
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
- **crypto.subtle shim (`src/crypto-shim.js`)**: Dopame's page context
  only provides `crypto.subtle.digest`, while the web vault also uses
  PBKDF2, AES-CBC/GCM, RSA-OAEP and HMAC. The backend injects a shim
  script (`/__crypto-shim.js`) into the web vault's HTML before `</head>`.
  The shim will provide pure-JS implementations keeping the Bitwarden
  encryption format unchanged. **Not implemented yet — placeholder only.**
- **Entry is `/`**: the window opens the web vault from the backend, so
  the vault is served by Vaultwarden itself, as upstream intends.

## Services: bundled vs on-site

Everything is bundled in the app; nothing is installed on site and there
are no remote services:

| Piece | Where | How it talks |
|---|---|---|
| Vaultwarden server (Rust) | `public/bin/vaultwarden` | Spawned by `src/server.ts` on `127.0.0.1:<ephemeral>`; the JS backend reverse-proxies it |
| Web vault (static files) | `public/web-vault/` | Served by Vaultwarden itself (`WEB_VAULT_FOLDER` points at the bundled copy) |
| SQLite database | App data directory (`DATA_FOLDER`) | Opened by Vaultwarden directly |

## Replacing the binary

Build on a machine with enough memory (the boss's Windows machine, or any
Linux x86_64 machine with several GB free). The small Linux VM used for
preparation cannot do the full release build (~600 MB available; Rocket +
Diesel need several GB).

```sh
# inside upstream/ (pinned at 2b31cea)
rustup toolchain install 1.100.0   # matches rust-toolchain.toml
cargo build --release --features sqlite,vendored_openssl
# Target must be Linux x86_64. From Windows this needs a Linux cross
# toolchain (x86_64-unknown-linux-musl target, or WSL2); from Linux the
# host target already is x86_64-unknown-linux-gnu.
cp target/release/vaultwarden ../public/bin/vaultwarden
chmod +x ../public/bin/vaultwarden
```

Then commit `public/bin/vaultwarden` and push. The backend detects a real
binary by its ELF header; with it in place it spawns Vaultwarden and
proxies it. No other file needs to change for the swap. (Detail:
`public/bin/README.md`.)

Why no prebuilt binary was used: Vaultwarden's GitHub releases
(checked 2026-12-02, latest 1.37.5) ship no binary assets — the project
distributes via Docker images only — and the Docker registry was
unreachable from the preparation VM, so no binary could be fetched.
A release binary would also be older than the pinned commit; building
from `2b31cea` keeps the submission reproducible from the pinned source.

## Verification (core checklist)

The challenge's core checklist (all four must pass in a clean environment).
Status: **not verified yet** — the binary and the crypto shim are pending.

1. **Register an account and set a master password** — open the app,
   create an account on the register page. No e-mail step (sign-up
   verification is off).
2. **Create a login item and a secure note** — in the vault, add one of
   each; both must appear in the item list.
3. **Lock, then unlock, items still there** — lock the vault, unlock with
   the master password, the items from (2) must still be listed.
4. **Create an organization and share an item** — register a second
   account first, then from the first account create an organization and
   invite the second (already registered) user; with no SMTP configured
   Vaultwarden accepts the invitation directly. Share one item into the
   organization and check it shows up for the organization.

Each item will be re-checked in `acdev dev` on Windows once the binary
and the shim land.

## AI tools used

- Muse (Meta) — migration scaffolding, backend proxy, documentation.
- Rust toolchain / Cargo — building Vaultwarden from the pinned source
  (next step, on the Windows machine).

## Layout

```
upstream/            Vaultwarden source, git submodule, pinned at 2b31cea
patches/             patches to upstream, one per change (none yet)
public/
  bin/vaultwarden    Vaultwarden Linux x86_64 binary (PLACEHOLDER for now)
  web-vault/         bw_web_builds v2026.11.0 (no .map files)
src/
  server.ts          thin JS backend: spawn + reverse proxy + shim injection
  crypto-shim.js     crypto.subtle polyfill (placeholder for now)
acde.config.jsonc    app config: id=vaultwarden, entry "/", backend
index.html           redirect to "/" (the backend serves the pages)
README.md            this file
LICENSE              AGPL-3.0 (upstream)
```
