// Node tests for the Vault Tools analysis (public/vault-tools/analyze.js)
// and the Butler action argument validation (public/dopame/bridge.js).
//
// Both modules are UMD and pure (no DOM, no crypto), so they can be
// required here and exercised against a fabricated Bitwarden JSON export.
// The browser pages (/vault-stats, /vault-check) only render what these
// functions return, so passing here covers the analysis logic end to end
// minus the file picker.
//
// Usage: node scripts/test-vault-tools.mjs
// The two modules are plain classic scripts (UMD), not ES modules, so they
// are loaded in a vm context like the shim test does — require() would load
// them as ESM under "type": "module" and the UMD global would not resolve.
// NOTE: assert is the loose (non-strict) build on purpose — the modules
// under test run in a vm context, so their objects have different
// prototypes and deepStrictEqual would fail on prototype identity even
// when the structures are equal.
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const sandbox = { console };
vm.createContext(sandbox);
vm.runInContext(readFileSync(join(ROOT, 'public', 'vault-tools', 'analyze.js'), 'utf8'), sandbox);
vm.runInContext(readFileSync(join(ROOT, 'public', 'dopame', 'bridge.js'), 'utf8'), sandbox);
const tools = sandbox.VaultTools;
const bridge = sandbox.__dopameBridge;

let pass = 0;
let fail = 0;
const results = [];
const failures = [];

async function check(name, fn) {
  try {
    await fn();
    pass += 1;
    results.push('ok   ' + name);
  } catch (e) {
    fail += 1;
    failures.push(name);
    results.push('FAIL ' + name + ' — ' + e.message);
  }
}

// --- fabricated Bitwarden .json export -------------------------------------
// 10 items: 7 logins (one with TOTP, one in an org), 1 secure note, 1 card,
// 1 identity. Built to trigger every check exactly once where counted.
const EXPORT = {
  encrypted: false,
  folders: [
    { id: 'f-work', name: 'Work' },
    { id: 'f-personal', name: 'Personal' },
  ],
  items: [
    { id: '1', type: 1, name: 'GitHub', folderId: 'f-work', organizationId: null, favorite: false,
      login: { username: 'alice', password: 'pw1', uris: [{ uri: 'https://github.com' }] },
      creationDate: '2026-01-15T10:00:00.000Z', revisionDate: '2026-06-01T10:00:00.000Z' },
    { id: '2', type: 1, name: 'GitHub backup', folderId: 'f-work', organizationId: null, favorite: false,
      login: { username: 'alice2', password: 'pw2', uris: [{ uri: 'https://github.com/settings' }] },
      creationDate: '2026-02-01T10:00:00.000Z', revisionDate: '2026-06-01T10:00:00.000Z' },
    { id: '3', type: 1, name: 'Old bank', folderId: null, organizationId: null, favorite: false,
      login: { username: 'bob', password: 'pw3', uris: [{ uri: 'https://bank.example.com' }] },
      creationDate: '2024-01-01T10:00:00.000Z', revisionDate: '2024-01-01T10:00:00.000Z' },
    { id: '4', type: 1, name: 'No user', folderId: null, organizationId: null, favorite: false,
      login: { username: '', password: 'pw4', uris: [{ uri: 'https://example.com' }] },
      creationDate: '2026-03-01T10:00:00.000Z', revisionDate: '2026-03-01T10:00:00.000Z' },
    { id: '5', type: 1, name: 'No address', folderId: null, organizationId: null, favorite: false,
      login: { username: 'u5', password: 'pw5', uris: [] },
      creationDate: '2026-03-01T10:00:00.000Z', revisionDate: '2026-03-01T10:00:00.000Z' },
    { id: '6', type: 1, name: 'Empty pass', folderId: null, organizationId: null, favorite: false,
      login: { username: 'u6', password: '', uris: [{ uri: 'https://empty.example.com' }] },
      creationDate: '2026-03-01T10:00:00.000Z', revisionDate: '2026-03-01T10:00:00.000Z' },
    { id: '7', type: 1, name: 'Work VPN', folderId: 'f-work', organizationId: 'org-1', favorite: true,
      login: { username: 'alice', password: 'pw7', uris: [{ uri: 'https://vpn.work.example.com' }], totp: 'otpauth://totp/x' },
      creationDate: '2026-04-01T10:00:00.000Z', revisionDate: '2026-04-01T10:00:00.000Z' },
    { id: '8', type: 2, name: 'My note', folderId: 'f-personal', organizationId: null, favorite: false,
      notes: 'hello', secureNote: { type: 0 },
      creationDate: '2026-05-01T10:00:00.000Z', revisionDate: '2026-05-01T10:00:00.000Z' },
    { id: '9', type: 3, name: 'Visa', folderId: 'f-personal', organizationId: null, favorite: false,
      card: { cardholderName: 'Alice' },
      creationDate: '2026-05-02T10:00:00.000Z', revisionDate: '2026-05-02T10:00:00.000Z' },
    { id: '10', type: 4, name: 'Me', folderId: null, organizationId: null, favorite: false,
      identity: { firstName: 'Alice' },
      creationDate: '2026-05-03T10:00:00.000Z', revisionDate: '2026-05-03T10:00:00.000Z' },
  ],
};
const NOW = new Date('2026-12-03T00:00:00.000Z').getTime();

// --- parseExport ------------------------------------------------------------
await check('parseExport accepts a valid export', () => {
  const parsed = tools.parseExport(JSON.stringify(EXPORT));
  assert.equal(parsed.items.length, 10);
  assert.equal(parsed.folders.length, 2);
});

await check('parseExport rejects an encrypted export', () => {
  assert.throws(
    () => tools.parseExport(JSON.stringify({ encrypted: true, items: [] })),
    /Encrypted export/,
  );
});

await check('parseExport rejects CSV text', () => {
  assert.throws(
    () => tools.parseExport('folder,favorite,type,name,notes\n,,,GitHub,\n'),
    /Not a JSON export/,
  );
});

await check('parseExport rejects non-export JSON', () => {
  assert.throws(() => tools.parseExport(JSON.stringify({ hello: 'world' })), /Not a Bitwarden/);
  assert.throws(() => tools.parseExport('not json at all'), /Not a JSON export/);
  assert.throws(() => tools.parseExport(''), /Empty file/);
});

// --- computeStats -----------------------------------------------------------
await check('computeStats counts by type and folder', () => {
  const s = tools.computeStats(tools.parseExport(JSON.stringify(EXPORT)));
  assert.equal(s.total, 10);
  assert.equal(s.byType.Login, 7);
  assert.equal(s.byType['Secure note'], 1);
  assert.equal(s.byType.Card, 1);
  assert.equal(s.byType.Identity, 1);
  assert.equal(s.byFolder.Work, 3);
  assert.equal(s.byFolder.Personal, 2);
  assert.equal(s.noFolder, 5);
  assert.equal(s.folders, 2);
  assert.equal(s.inOrganization, 1);
  assert.equal(s.personal, 9);
  assert.equal(s.withTotp, 1);
  assert.equal(s.favorites, 1);
  assert.equal(s.oldest, '2024-01-01');
  assert.equal(s.newest, '2026-05-03');
});

await check('computeStats timeline groups by creation month', () => {
  const s = tools.computeStats(tools.parseExport(JSON.stringify(EXPORT)));
  const months = Object.fromEntries(s.timeline.map((t) => [t.month, t.count]));
  assert.equal(months['2026-01'], 1);
  assert.equal(months['2026-03'], 3);
  assert.equal(months['2026-05'], 3);
  assert.equal(months['2024-01'], 1);
});

// --- checkDuplicatesAndGaps -------------------------------------------------
await check('duplicate URIs group by host', () => {
  const r = tools.checkDuplicatesAndGaps(tools.parseExport(JSON.stringify(EXPORT)), NOW);
  assert.equal(r.duplicateUris.length, 1);
  assert.equal(r.duplicateUris[0].host, 'github.com');
  assert.equal(r.duplicateUris[0].count, 2);
  assert.deepEqual(r.duplicateUris[0].items.map((i) => i.name).sort(), ['GitHub', 'GitHub backup']);
});

await check('missing fields and empty passwords are listed', () => {
  const r = tools.checkDuplicatesAndGaps(tools.parseExport(JSON.stringify(EXPORT)), NOW);
  assert.deepEqual(r.missingUsername.map((i) => i.name), ['No user']);
  assert.deepEqual(r.missingUri.map((i) => i.name), ['No address']);
  assert.deepEqual(r.emptyPassword.map((i) => i.name), ['Empty pass']);
});

await check('stale means unchanged for over a year', () => {
  const r = tools.checkDuplicatesAndGaps(tools.parseExport(JSON.stringify(EXPORT)), NOW);
  assert.deepEqual(r.stale.map((i) => i.name), ['Old bank']);
  assert.equal(r.stale[0].revisionDate, '2024-01-01');
  // A revision 364 days before NOW is not stale.
  const fresh = tools.checkDuplicatesAndGaps(
    tools.parseExport(JSON.stringify({
      encrypted: false,
      folders: [],
      items: [{ id: 'x', type: 1, name: 'Fresh', login: { username: 'u', password: 'p', uris: [] },
        revisionDate: '2025-12-04T00:00:00.000Z' }],
    })),
    NOW,
  );
  assert.equal(fresh.stale.length, 0);
});

await check('no-folder items are listed', () => {
  const r = tools.checkDuplicatesAndGaps(tools.parseExport(JSON.stringify(EXPORT)), NOW);
  assert.deepEqual(r.noFolder.map((i) => i.name).sort(), ['Empty pass', 'Me', 'No address', 'No user', 'Old bank']);
});

await check('normalizeHost strips scheme, www, port and path', () => {
  assert.equal(tools.normalizeHost('https://WWW.Example.com:8080/path?q=1'), 'example.com');
  assert.equal(tools.normalizeHost('example.com'), 'example.com');
  assert.equal(tools.normalizeHost('androidapp://com.example.app'), 'com.example.app');
  assert.equal(tools.normalizeHost(''), '');
});

// --- bridge validateArgs ----------------------------------------------------
await check('bridge validateArgs accepts valid calls', () => {
  assert.deepEqual(bridge.validateArgs('register_account', { email: 'a@b.c', masterPassword: 'x' }), { ok: true });
  assert.deepEqual(bridge.validateArgs('lock_unlock_vault', { action: 'unlock', masterPassword: 'x' }), { ok: true });
  assert.deepEqual(bridge.validateArgs('share_item', { itemName: 'GitHub', organizationName: 'Org' }), { ok: true });
});

await check('bridge validateArgs rejects bad calls', () => {
  assert.equal(bridge.validateArgs('register_account', { email: 'a@b.c' }).ok, false);
  assert.equal(bridge.validateArgs('register_account', { email: '', masterPassword: 'x' }).ok, false);
  assert.equal(bridge.validateArgs('register_account', { email: 'a@b.c', masterPassword: 42 }).ok, false);
  assert.equal(bridge.validateArgs('lock_unlock_vault', { action: 'explode' }).ok, false);
  assert.equal(bridge.validateArgs('no_such_action', {}).ok, false);
  assert.equal(bridge.validateArgs('create_login_item', null).ok, false);
});

await check('bridge declares the 6 actions from the config', () => {
  assert.deepEqual(Object.keys(bridge.ACTIONS).sort(), [
    'create_login_item',
    'create_organization',
    'create_secure_note',
    'lock_unlock_vault',
    'register_account',
    'share_item',
  ]);
});

console.log('\n' + results.join('\n'));
console.log(`\n${pass} passed, ${fail} failed${failures.length ? ' (' + failures.join(', ') + ')' : ''}`);
process.exit(fail ? 1 : 0);
