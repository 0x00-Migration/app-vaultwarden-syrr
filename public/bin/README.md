# Binary: official Alpine build (main solution)

`public/bin/vaultwarden` is currently a placeholder text file (see the file
itself). The app needs the real Linux x86_64 Vaultwarden binary. Main
solution: reuse the official pre-built binary from the Alpine image — the
challenge guide allows programs to be packaged with the app, and
Vaultwarden's GitHub releases ship no binary assets (Docker images only).

- **Image**: `vaultwarden/server:1.37.5-alpine` (statically linked binary;
  do NOT use the Debian-based `1.37.5`/`latest` image — dynamically linked)
- **Image digest** (manifest list, Docker Hub 2026-12-02):
  `sha256:bbe684a02d6b0db54256ff88eac9754f4519284a7b26314afc241fd7d0918191`
  (amd64 manifest:
  `sha256:bda2ee084beddcb179ca433a2c24a548205fef9d3807319e3d27aed02eeed3ce`)
- **License**: AGPL-3.0-only, same as upstream
- **Source match**: the `upstream/` submodule is pinned at the `1.37.5`
  release tag (commit `6ed6921`), the same version as the image.

Extraction (`.github/workflows/extract-vaultwarden-alpine.yml`, manual
trigger; or by hand where Docker is available):

```sh
docker pull vaultwarden/server:1.37.5-alpine
docker create --name vw vaultwarden/server:1.37.5-alpine
docker cp vw:/vaultwarden ./vaultwarden-alpine
docker rm vw
file ./vaultwarden-alpine   # must be ELF 64-bit x86-64, statically linked
./vaultwarden-alpine --version
cp ./vaultwarden-alpine ../public/bin/vaultwarden
chmod +x ../public/bin/vaultwarden
```

Then commit `public/bin/vaultwarden` and push. The backend detects a real
binary by its ELF header; with the binary in place it spawns Vaultwarden
on 127.0.0.1 with an ephemeral port and reverse-proxies it. No other file
needs to change for the swap.

Status (2026-12-03): the real binary has landed in this directory
(`vaultwarden`, 51,852,024 bytes). Extracted by GitHub Actions run
46988834094 (`Extract Vaultwarden Alpine binary`, ~10 s) from
`vaultwarden/server:1.37.5-alpine`, digest
`sha256:bbe684a02d6b0db54256ff88eac9754f4519284a7b26314afc241fd7d0918191`,
and re-verified locally after download: `ELF 64-bit LSB pie executable,
x86-64, static-pie linked, not stripped`; `ldd` reports statically
linked; `./vaultwarden --version` prints `Vaultwarden 1.37.5` (exit 0;
the "Web-Vault Version file missing" line is expected — the web vault is
served separately from `public/web-vault/`).

## Backup: build from source

`.github/workflows/build-vaultwarden.yml` (manual trigger) builds the
pinned submodule on a Linux runner
(`cargo build --release --features sqlite,vendored_openssl`) and uploads
it as `vaultwarden-linux-x86_64`; or build locally on a machine with
enough memory (the small preparation VM cannot do a full release build —
~600 MB available, Rocket + Diesel need several GB; from Windows this
needs a Linux cross toolchain or WSL2). Use the source-built binary only
if the Alpine binary fails verification.
