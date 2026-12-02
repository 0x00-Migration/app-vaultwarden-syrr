# patches/

One patch per change to the upstream Vaultwarden source, if any is needed.

Currently there are no patches: the migration needs no changes to the
Vaultwarden Rust code. The backend is a separate thin JS layer
(`src/server.ts`) that starts the unmodified binary and reverse-proxies it,
and the web vault is used as published (see `public/web-vault/`).

If a change to upstream becomes necessary (e.g. a startup or path
adjustment), add it here as `<short-name>.patch` (produced with
`git -C upstream diff` or `git format-patch`) together with a one-line
note in this file explaining why it exists.
