# Replacing the placeholder binary

`public/bin/vaultwarden` is currently a placeholder text file (see the file
itself). The app needs a real Linux x86_64 Vaultwarden binary built from
the pinned upstream commit `2b31cea` (2026-12-01, in `upstream/`).

Build it on a machine with enough memory (the boss's Windows machine, or
any Linux x86_64 machine with several GB free):

```sh
# inside upstream/ (the git submodule, pinned at 2b31cea)
rustup toolchain install 1.100.0   # matches rust-toolchain.toml
cargo build --release --features sqlite,vendored_openssl
# Note: the target must be Linux x86_64. From Windows this needs a Linux
# cross toolchain (e.g. the x86_64-unknown-linux-musl target, or WSL2);
# from Linux, the host target is already x86_64-unknown-linux-gnu.
cp target/release/vaultwarden ../public/bin/vaultwarden
chmod +x ../public/bin/vaultwarden
```

Then commit `public/bin/vaultwarden` and push. The backend detects a real
binary by its ELF header; with the binary in place it spawns Vaultwarden
on 127.0.0.1 with an ephemeral port and reverse-proxies it. No other file
needs to change for the swap.
