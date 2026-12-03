// Thin JS backend for the Vaultwarden app on Dopame OS.
//
// The web vault and the Vaultwarden server are served by the Vaultwarden
// binary itself (a Rust program). This backend only:
//   1. starts the bundled `vaultwarden` binary on 127.0.0.1 with a free
//      port (Vaultwarden's Rocket server has no unix-socket option, so a
//      loopback TCP port plus this proxy is the way to reach it), and
//   2. listens on the port Dopame gives it (acdev's preload turns the
//      listen() into an AF_UNIX socket) and reverse-proxies every request
//      to Vaultwarden, injecting the crypto.subtle shim into HTML pages.
//   3. serves the Vault Tools pages (/vault-stats, /vault-check) and the
//      Butler action bridge (/__bridge.js) directly — they need no
//      Vaultwarden process, so they also work in skeleton mode.
//
// Environment given to the backend by the runtime: ACDE_APP_ID,
// ACDE_APP_DATA (also the working directory), ACDE_APP_SOCKETS, PORT.
// The backend's working directory is the app's data directory, so the
// SQLite database lives there (DATA_FOLDER).
//
// Skeleton mode: if public/bin/vaultwarden is still the placeholder text
// file (no ELF header), no Vaultwarden process is started. The backend
// still answers: "/" serves a status page, /api/health reports
// {status:"skeleton"}, and /__crypto-shim.js serves the crypto shim.

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { spawn, type ChildProcess } from 'node:child_process'
import { createSocket } from 'node:dgram'
import { openSync, readSync, closeSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Readable } from 'node:stream'
import { loadCryptoShimSource } from './crypto-shim.js'

// --- package layout -------------------------------------------------------
// The built package has backend/ next to web/ (web holds the files copied
// from public/: bin/vaultwarden, web-vault/ and vendor/). The backend entry
// sits at backend/server.js on acdev 0.1.3 but at backend/src/server.js on
// acdev 1.2.3, so the web directory is found by walking up from the
// backend's own directory until a web/ directory exists, instead of
// assuming a fixed depth. Both layouts keep working.
const BACKEND_DIR = dirname(fileURLToPath(new URL(import.meta.url)))
function findPackageWebDir(start: string): string {
  let dir = start
  for (;;) {
    const candidate = join(dir, 'web')
    try {
      if (statSync(candidate).isDirectory()) return candidate
    } catch {
      // no web/ here; keep walking up
    }
    const parent = dirname(dir)
    if (parent === dir) break // reached the filesystem root
    dir = parent
  }
  // No web/ found anywhere above: fall back to the old one-level-up path
  // so a broken package fails the same way it did before (loudly, downstream).
  return join(start, '..', 'web')
}
const PACKAGE_WEB_DIR = findPackageWebDir(BACKEND_DIR)
const BINARY_PATH = join(PACKAGE_WEB_DIR, 'bin', 'vaultwarden')
const WEB_VAULT_DIR = join(PACKAGE_WEB_DIR, 'web-vault')

// --- chunk 368 inline workaround -----------------------------------------
// The web vault loads chunk 368 (the Bitwarden WASM SDK, 368.<hash>.js)
// with a webpack dynamic import at startup. In the Dopame webview that
// dynamic script load times out (webpack's 120 s default) and the app never
// leaves the Loading spinner ("IpcService not initialized"), even though
// the file is in the package and loads in ~13 ms when fetched manually.
//
// Tried first: <link rel="preload" as="script"> in <head> (2026-12-03).
// It did not help — the same ChunkLoadError still fired at 121 s, so the
// dynamic script load itself is what breaks, not the fetch being slow.
// What works instead: inline the chunk's source into the page before the
// vault's main bundle runs. The chunk is a plain webpack JSONP push
// (self.webpackChunk_bitwarden_web_vault.push([[368], ...])), and the main
// bundle's runtime processes pre-queued pushes at init
// (i.forEach(t.bind(null,0)) in main.*.js), so webpack's later import of
// chunk 368 resolves immediately with no script tag inserted at all.
// The chunk is 24 KB, has no </script> in it (verified), and the
// replacement below escapes it anyway.
//
// The filename carries a content hash, so both the file and its source are
// discovered at runtime from the web-vault directory (not hardcoded); if
// discovery fails the app simply runs without the workaround, exactly as
// before. One side effect: Vaultwarden's CSP is script-src 'self' with no
// 'unsafe-inline', which would block the inline script, so the proxy adds
// 'unsafe-inline' to script-src for the HTML responses it injects into
// (see proxyToVaultwarden). The inlined code is our own vendored chunk,
// same trust level as the external scripts already injected.
function loadChunk368(dir: string): { file: string; source: string } | null {
  let files: string[] = []
  try {
    files = readdirSync(dir).filter((f) => /^368\..*\.js$/.test(f))
  } catch (err) {
    console.error(`[vaultwarden] chunk-368 discovery failed: ${(err as Error).message}`)
    return null
  }
  if (files.length !== 1) {
    console.error(`[vaultwarden] chunk-368 inline disabled: expected exactly one 368.*.js in ${dir}, found ${files.length}`)
    return null
  }
  try {
    const source = readFileSync(join(dir, files[0]), 'utf8')
    console.log(`[vaultwarden] inlining web-vault chunk 368: ${files[0]} (${source.length} bytes)`)
    return { file: files[0], source }
  } catch (err) {
    console.error(`[vaultwarden] chunk-368 read failed: ${(err as Error).message}`)
    return null
  }
}
const CHUNK_368 = loadChunk368(WEB_VAULT_DIR)

// The crypto shim served at /__crypto-shim.js (noble + forge + shim.js from
// public/vendor/, concatenated at startup; UA-only fallback if incomplete).
const CRYPTO_SHIM_SOURCE = loadCryptoShimSource(PACKAGE_WEB_DIR)

// Vault Tools pages + scripts (new features, see public/vault-tools/ and
// public/dopame/bridge.js). Loaded at startup from the package web dir;
// a missing file is logged and its route answers 404 instead of crashing
// the backend. The tools pages work on an exported .json file and do not
// need Vaultwarden to be up, so they are served even in skeleton mode.
function loadPackageFile(relPath: string): string | null {
  try {
    return readFileSync(join(PACKAGE_WEB_DIR, relPath), 'utf8')
  } catch {
    console.error(`[vaultwarden] package file missing: ${relPath}`)
    return null
  }
}
const VAULT_TOOLS_JS = loadPackageFile('vault-tools/tools.js')
const BRIDGE_JS = loadPackageFile('dopame/bridge.js')
const VAULT_STATS_HTML = loadPackageFile('vault-tools/vault-stats.html')
const VAULT_CHECK_HTML = loadPackageFile('vault-tools/vault-check.html')
const ANALYZE_JS = loadPackageFile('vault-tools/analyze.js')

const PORT = Number(process.env.PORT || 3000)

let vaultPort: number | null = null
let vaultReady = false
let vaultChild: ChildProcess | null = null
// Set once startVaultwarden() runs: whether a real binary exists (skeleton
// builds have none), and the promise for its startup, so the first page
// load can wait briefly for Vaultwarden instead of serving the skeleton
// page while the binary is still starting (~1.5s).
let vaultBinaryReal = false
let vaultStarting: Promise<void> | null = null

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

function isRealBinary(path: string): boolean {
  let fd = -1
  try {
    fd = openSync(path, 'r')
    const head = Buffer.alloc(4)
    if (readSync(fd, head, 0, 4, 0) !== 4) return false
    return head[0] === 0x7f && head[1] === 0x45 && head[2] === 0x4c && head[3] === 0x46 // \x7fELF
  } catch {
    return false
  } finally {
    if (fd >= 0) closeSync(fd)
  }
}

function pickFreePort(): Promise<number> {
  // Under acdev, net.Server.listen() is redirected to an AF_UNIX socket
  // and address().port comes back as the requested port (0 for "any"), so
  // a TCP probe cannot tell us a free port. A UDP bind(0) is not redirected
  // (only a non-zero UDP port is refused) and its address().port is the
  // real assigned port. UDP and TCP ports are separate namespaces, so the
  // number is free for Rocket's TCP bind.
  return new Promise((resolve, reject) => {
    const sock = createSocket('udp4')
    sock.once('error', reject)
    sock.bind(0, '127.0.0.1', () => {
      const port = (sock.address() as { port: number }).port
      sock.close(() => resolve(port))
    })
  })
}

// Wait briefly for Vaultwarden to become ready (bounded: the first page
// load should not hang if the binary fails to start). No-op in skeleton
// mode or once startup has finished.
async function waitForVaultReadyBriefly(timeoutMs = 6000): Promise<void> {
  if (vaultReady || !vaultBinaryReal || !vaultStarting) return
  await Promise.race([vaultStarting, sleep(timeoutMs)])
}

async function waitForVaultwarden(port: number, timeoutMs = 20000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      // Any HTTP answer (even 4xx) means Rocket is up.
      const res = await fetch(`http://127.0.0.1:${port}/`)
      if (res.status > 0) return true
    } catch {
      // Not up yet.
    }
    await sleep(250)
  }
  return false
}

async function startVaultwarden(): Promise<void> {
  vaultBinaryReal = isRealBinary(BINARY_PATH)
  if (!vaultBinaryReal) {
    console.log(`[vaultwarden] no real binary at ${BINARY_PATH} (skeleton mode)`)
    return
  }
  const port = await pickFreePort()
  if (!port) throw new Error('[vaultwarden] could not pick a free port')
  const dataDir = process.env.ACDE_APP_DATA || process.cwd()
  const env = {
    ...process.env,
    DATA_FOLDER: dataDir,
    ROCKET_ADDRESS: '127.0.0.1',
    ROCKET_PORT: String(port),
    DOMAIN: 'http://acde.local',
    WEB_VAULT_FOLDER: WEB_VAULT_DIR,
    SIGNUPS_ALLOWED: 'true',
    SIGNUPS_VERIFY: 'false',
    ENABLE_WEBSOCKET: 'false',
  }
  console.log(`[vaultwarden] starting ${BINARY_PATH} on 127.0.0.1:${port}, data in ${dataDir}`)
  vaultChild = spawn(BINARY_PATH, [], { env, cwd: dataDir, stdio: ['ignore', 'pipe', 'pipe'] })
  vaultChild.stdout?.on('data', (d: Buffer) => process.stdout.write(`[vaultwarden] ${d}`))
  vaultChild.stderr?.on('data', (d: Buffer) => process.stderr.write(`[vaultwarden] ${d}`))
  vaultChild.on('error', (err) => {
    console.error(`[vaultwarden] failed to start: ${err.message}`)
    vaultReady = false
    vaultPort = null
  })
  vaultChild.on('exit', (code, signal) => {
    console.log(`[vaultwarden] exited (code=${code}, signal=${signal})`)
    vaultReady = false
    vaultPort = null
  })
  if (await waitForVaultwarden(port)) {
    vaultPort = port
    vaultReady = true
    console.log(`[vaultwarden] up on 127.0.0.1:${port}`)
  } else {
    console.log('[vaultwarden] did not become ready within 20s')
  }
}

// --- HTTP plumbing ---------------------------------------------------------

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'content-length',
])

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

function injectPageScripts(html: string): string {
  // The crypto shim first (the vault needs it before its own scripts run),
  // then the inlined chunk 368 (must execute before the vault's deferred
  // main bundle, so webpack finds it already registered), then the Vault
  // Tools entry point (floating button), the Butler action bridge, and the
  // action loader (registers the bridge handlers with the 1.2.3 action
  // module). All are same-origin; none of them touches the vault's data.
  // The chunk inline is only added to the web-vault page itself
  // (identified by <app-root), not to other HTML the backend may proxy.
  const tags = '<script src="/__crypto-shim.js"></script>'
    + (CHUNK_368 && html.includes('<app-root')
      ? `<script>${CHUNK_368.source.replace(/<\/script/gi, '<\\/script')}</script>`
      : '')
    + '<script src="/__vault-tools.js"></script>'
    + '<script src="/__bridge.js"></script>'
    // Butler action loader: imports the 1.2.3 action module and registers
    // the parked bridge handlers, so Butler can call all 6 actions. Inline
    // (like chunk 368) so it runs right after the bridge loads; the proxy
    // already adds 'unsafe-inline' to script-src for injected pages. If
    // the module is unavailable the loader logs and the vault works normally.
    + `<script>(async function () { try { var mod = await import('acde:actions'); var bridge = window.__dopameBridge; if (!bridge) throw new Error('bridge not loaded'); bridge.register(mod); } catch (e) { console.log('[vaultwarden] bridge loader: action module unavailable (' + e.message + ')'); } })();</script>`
  if (html.includes('__crypto-shim.js')) return html
  const match = html.match(/<\/head\s*>/i)
  if (match?.index !== undefined) return html.slice(0, match.index) + tags + html.slice(match.index)
  return tags + html
}

function skeletonPage(): string {
  return `<!doctype html>
<html lang="en">
  <head><meta charset="utf-8" /><title>Vaultwarden (skeleton)</title></head>
  <body style="font: 15px/1.5 system-ui, sans-serif; margin: 32px">
    <h1>Vaultwarden &mdash; skeleton build</h1>
    <p>The Vaultwarden binary has not been installed yet, so the vault is not
    running. This is the lifeline skeleton pushed to keep the claimed project
    alive.</p>
    <p>To finish the app: build Vaultwarden from the pinned upstream commit
    (see README.md &ldquo;Replacing the binary&rdquo;), copy the Linux x86_64
    binary to <code>public/bin/vaultwarden</code>, make it executable, and
    push. No other file needs to change.</p>
    <p>Status: <a href="/api/health">/api/health</a></p>
  </body>
</html>`
}

async function proxyToVaultwarden(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!vaultReady) {
    // The binary may still be starting: give it a few seconds before
    // reporting skeleton/bad-gateway, so the first page load does not
    // serve the skeleton page just because Vaultwarden needs ~1.5s.
    await waitForVaultReadyBriefly()
  }
  if (!vaultReady || vaultPort === null) {
    res.writeHead(503, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: 'vaultwarden binary not installed yet (skeleton build)', status: 'skeleton' }))
    return
  }
  const target = `http://127.0.0.1:${vaultPort}${req.url || '/'}`
  const headers: Record<string, string> = {}
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined || HOP_BY_HOP.has(name.toLowerCase())) continue
    headers[name] = Array.isArray(value) ? value.join(', ') : value
  }
  let body: Buffer | undefined
  if (req.method !== 'GET' && req.method !== 'HEAD') body = await readBody(req)
  let upstream: Response
  try {
    upstream = await fetch(target, {
      method: req.method,
      headers,
      body,
      redirect: 'manual',
      ...(body ? { duplex: 'half' } as Record<string, unknown> : {}),
    })
  } catch (err) {
    console.error(`[vaultwarden] proxy to ${target} failed: ${(err as Error).message}`)
    if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: 'vaultwarden unreachable', status: 'bad-gateway' }))
    return
  }
  const outHeaders: Record<string, string> = {}
  upstream.headers.forEach((value, name) => {
    if (!HOP_BY_HOP.has(name.toLowerCase())) outHeaders[name] = value
  })
  const contentType = upstream.headers.get('content-type') || ''
  if (contentType.includes('text/html')) {
    // Buffer HTML so the page scripts can be injected before </head>.
    const raw = await upstream.text()
    const html = injectPageScripts(raw)
    delete outHeaders['content-length']
    if (CHUNK_368 && raw.includes('<app-root')) {
      // The inlined chunk 368 is blocked by Vaultwarden's CSP (script-src
      // 'self', no 'unsafe-inline'), so add 'unsafe-inline' to script-src
      // only, leaving every other directive untouched. Only for the
      // web-vault page we actually inlined into.
      const csp = outHeaders['content-security-policy']
      const m = csp?.match(/script-src[^;]*/)
      if (m && !m[0].includes("'unsafe-inline'")) {
        outHeaders['content-security-policy'] = csp.replace(/script-src[^;]*/, (d) => `${d} 'unsafe-inline'`)
      }
    }
    res.writeHead(upstream.status, outHeaders)
    res.end(html)
    return
  }
  res.writeHead(upstream.status, outHeaders)
  if (upstream.body) {
    Readable.fromWeb(upstream.body as never).pipe(res)
  } else {
    res.end()
  }
}

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url || '/', 'http://localhost')
  if (url.pathname === '/__crypto-shim.js') {
    res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' })
    res.end(CRYPTO_SHIM_SOURCE)
    return
  }
  // Vault Tools: the floating-button script and the Butler bridge are
  // injected into the web vault pages; the two tools pages and their
  // shared analysis module are served directly (no Vaultwarden needed).
  const toolRoutes: Record<string, { content: string | null; type: string }> = {
    '/__vault-tools.js': { content: VAULT_TOOLS_JS, type: 'text/javascript; charset=utf-8' },
    '/__bridge.js': { content: BRIDGE_JS, type: 'text/javascript; charset=utf-8' },
    '/vault-stats': { content: VAULT_STATS_HTML, type: 'text/html; charset=utf-8' },
    '/vault-check': { content: VAULT_CHECK_HTML, type: 'text/html; charset=utf-8' },
    '/vault-tools/analyze.js': { content: ANALYZE_JS, type: 'text/javascript; charset=utf-8' },
  }
  const tool = toolRoutes[url.pathname]
  if (tool) {
    if (tool.content === null) {
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'vault tool not found in package' }))
      return
    }
    res.writeHead(200, { 'content-type': tool.type, 'cache-control': 'no-store' })
    res.end(tool.content)
    return
  }
  if (url.pathname === '/api/health') {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        status: vaultReady ? 'ok' : 'skeleton',
        app: 'vaultwarden',
        vaultwarden: vaultReady ? 'up' : 'binary-missing',
      }),
    )
    return
  }
  if (url.pathname === '/' && !vaultReady) {
    await waitForVaultReadyBriefly()
    if (vaultReady) {
      await proxyToVaultwarden(req, res)
      return
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(skeletonPage())
    return
  }
  await proxyToVaultwarden(req, res)
}

const server = createServer((req, res) => {
  handle(req, res).catch((err) => {
    console.error(`[vaultwarden] backend error: ${(err as Error).message}`)
    if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: 'backend error' }))
  })
})

// listen() is turned into an AF_UNIX socket by acdev's preload.
server.listen(PORT, () => console.log(`[vaultwarden] backend listening on ${PORT}`))

vaultStarting = startVaultwarden().catch((err) => console.error(`[vaultwarden] startup error: ${(err as Error).message}`))

function shutdown(): void {
  try {
    server.close()
  } catch {
    // Already closed.
  }
  if (vaultChild && !vaultChild.killed) {
    vaultChild.kill('SIGTERM')
    setTimeout(() => {
      try {
        vaultChild?.kill('SIGKILL')
      } catch {
        // Already gone.
      }
    }, 2000)
  }
  setTimeout(() => process.exit(0), 2500).unref()
}
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
