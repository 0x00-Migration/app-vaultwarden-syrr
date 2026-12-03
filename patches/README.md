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

## Web-vault build-time patch (not upstream source)

`public/web-vault/` is the published `bw_web_builds` bundle, not source we
compile, so its one fix is applied by a script instead of a `.patch` file:

- **`scripts/patch-web-vault.mjs`** — the "isDev patch". The web vault's
  `ApiService` refuses every `http://` API call unless
  `platformUtilsService.isDev()` returns true, and the built bundle
  hardcodes `isDev(){return!1}`. Dopame pages run on
  `http://acde.local`, so without the patch registration fails at the
  first step (`Insecure URL not allowed. All URLs must use HTTPS.`). The
  script replaces only the four HTTPS-guard conditions
  (`&&!this.platformUtilsService.isDev())throw new xn` → `&&!1)throw new xn`)
  in `public/web-vault/app/main.*.js`, leaving `isDev()` itself untouched
  (it also gates dev logging and the default vault timeout). It is
  idempotent and exits non-zero unless exactly 4 sites are replaced, so a
  future web-vault upgrade that changes the minified text fails loudly
  instead of silently shipping an unpatched bundle. Run it after any
  web-vault upgrade, before `acdev build`.
