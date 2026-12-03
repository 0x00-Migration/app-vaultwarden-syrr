// Shared analysis for the Vault Tools pages (public/vault-tools/).
//
// Pure functions, no DOM, no crypto: they work on a Bitwarden JSON export
// (Tools -> Export vault -> .json, unencrypted), which is already decrypted.
// UMD so the pages load it with a <script> tag and the Node test can
// require() it.
//
// Why these tools exist: the bundled web vault already has an export
// (Tools -> Export vault) and client-side reports (weak / reused / exposed
// passwords), so neither is a new feature. What it does NOT have is an
// overview of the vault (counts, folders, timeline) or checks for
// duplicate logins, missing fields and stale items — those are the two
// tools built on this module.

(function (root, factory) {
  var api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.VaultTools = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var TYPE_NAMES = { 1: 'Login', 2: 'Secure note', 3: 'Card', 4: 'Identity' };
  var STALE_DAYS = 365;

  function typeName(type) {
    return TYPE_NAMES[type] || 'Other';
  }

  function parseDate(value) {
    if (!value) return null;
    var d = new Date(value);
    return isNaN(d.getTime()) ? null : d;
  }

  function monthKey(date) {
    var m = date.getMonth() + 1;
    return date.getFullYear() + '-' + (m < 10 ? '0' + m : '' + m);
  }

  // Parse a Bitwarden JSON export. Throws a readable Error for encrypted
  // exports, CSV exports and anything that is not a Bitwarden export.
  function parseExport(text) {
    if (typeof text !== 'string' || text.trim().length === 0) {
      throw new Error('Empty file: export the vault as .json (Tools -> Export vault) and drop that file here.');
    }
    var trimmed = text.trim();
    if (trimmed.charAt(0) !== '{') {
      throw new Error('Not a JSON export: this tool reads the .json export (Tools -> Export vault -> .json), not .csv.');
    }
    var data;
    try {
      data = JSON.parse(trimmed);
    } catch (e) {
      throw new Error('Could not parse the export as JSON: ' + e.message);
    }
    if (!data || typeof data !== 'object' || !Array.isArray(data.items)) {
      throw new Error('Not a Bitwarden vault export: expected an object with an "items" array.');
    }
    if (data.encrypted === true) {
      throw new Error('Encrypted export: export again as .json without encryption (Tools -> Export vault -> .json, not .json-encrypted).');
    }
    return {
      folders: Array.isArray(data.folders) ? data.folders : [],
      items: data.items,
    };
  }

  // Overview statistics for the vault: counts by type / folder /
  // organization, TOTP and favorites, and a creation timeline.
  function computeStats(parsed) {
    var items = parsed.items;
    var folders = parsed.folders;
    var folderName = {};
    folders.forEach(function (f) { if (f && f.id) folderName[f.id] = f.name || f.id; });

    var byType = { Login: 0, 'Secure note': 0, Card: 0, Identity: 0, Other: 0 };
    var byFolder = {};
    var byMonth = {};
    var withTotp = 0;
    var favorites = 0;
    var inOrganization = 0;
    var noFolder = 0;
    var oldest = null;
    var newest = null;

    items.forEach(function (item) {
      byType[typeName(item.type)] += 1;
      if (item.favorite) favorites += 1;
      if (item.organizationId) inOrganization += 1;
      if (item.folderId && folderName[item.folderId]) {
        var fn = folderName[item.folderId];
        byFolder[fn] = (byFolder[fn] || 0) + 1;
      } else {
        noFolder += 1;
      }
      if (item.type === 1 && item.login && item.login.totp) withTotp += 1;
      var created = parseDate(item.creationDate);
      if (created) {
        var key = monthKey(created);
        byMonth[key] = (byMonth[key] || 0) + 1;
        if (!oldest || created < oldest) oldest = created;
        if (!newest || created > newest) newest = created;
      }
    });

    var timeline = Object.keys(byMonth).sort().map(function (k) {
      return { month: k, count: byMonth[k] };
    });

    return {
      total: items.length,
      folders: folders.length,
      byType: byType,
      byFolder: byFolder,
      noFolder: noFolder,
      inOrganization: inOrganization,
      personal: items.length - inOrganization,
      withTotp: withTotp,
      favorites: favorites,
      timeline: timeline,
      oldest: oldest ? oldest.toISOString().slice(0, 10) : null,
      newest: newest ? newest.toISOString().slice(0, 10) : null,
    };
  }

  // Normalize a URI to its host for duplicate detection: lower case,
  // strip the scheme, www., port and path.
  function normalizeHost(uri) {
    if (!uri || typeof uri !== 'string') return '';
    var u = uri.trim().toLowerCase();
    u = u.replace(/^[a-z][a-z0-9+.-]*:\/\//, '');
    var host = u.split('/')[0].split('?')[0].split('#')[0];
    host = host.replace(/^www\./, '').replace(/:\d+$/, '');
    return host;
  }

  function itemLabel(item) {
    return item.name || '(unnamed item)';
  }

  function loginUris(item) {
    if (item.type !== 1 || !item.login || !Array.isArray(item.login.uris)) return [];
    return item.login.uris
      .map(function (u) { return u && typeof u.uri === 'string' ? u.uri.trim() : ''; })
      .filter(function (u) { return u.length > 0; });
  }

  // Checks the upstream reports do NOT cover: same-site duplicate logins,
  // missing username / URI, empty passwords, items never filed in a folder,
  // and items not changed in over a year.
  function checkDuplicatesAndGaps(parsed, nowMs) {
    var now = typeof nowMs === 'number' ? nowMs : Date.now();
    var staleBefore = now - STALE_DAYS * 24 * 60 * 60 * 1000;
    var items = parsed.items;

    var byHost = {};
    var missingUsername = [];
    var missingUri = [];
    var emptyPassword = [];
    var stale = [];
    var noFolder = [];

    items.forEach(function (item) {
      if (!item.folderId) noFolder.push({ id: item.id, name: itemLabel(item), type: typeName(item.type) });
      var revised = parseDate(item.revisionDate);
      if (revised && revised.getTime() < staleBefore) {
        stale.push({ id: item.id, name: itemLabel(item), type: typeName(item.type), revisionDate: revised.toISOString().slice(0, 10) });
      }
      if (item.type !== 1 || !item.login) return;
      var username = typeof item.login.username === 'string' ? item.login.username.trim() : '';
      var password = typeof item.login.password === 'string' ? item.login.password : '';
      var uris = loginUris(item);
      if (username.length === 0) missingUsername.push({ id: item.id, name: itemLabel(item) });
      if (uris.length === 0) missingUri.push({ id: item.id, name: itemLabel(item) });
      if (password.length === 0) emptyPassword.push({ id: item.id, name: itemLabel(item) });
      uris.forEach(function (uri) {
        var host = normalizeHost(uri);
        if (!host) return;
        if (!byHost[host]) byHost[host] = [];
        byHost[host].push({ id: item.id, name: itemLabel(item), username: username });
      });
    });

    var duplicateUris = Object.keys(byHost)
      .sort()
      .filter(function (host) { return byHost[host].length > 1; })
      .map(function (host) { return { host: host, count: byHost[host].length, items: byHost[host] }; });

    return {
      duplicateUris: duplicateUris,
      missingUsername: missingUsername,
      missingUri: missingUri,
      emptyPassword: emptyPassword,
      stale: stale,
      noFolder: noFolder,
      checked: items.length,
    };
  }

  return {
    parseExport: parseExport,
    computeStats: computeStats,
    checkDuplicatesAndGaps: checkDuplicatesAndGaps,
    normalizeHost: normalizeHost,
    typeName: typeName,
    STALE_DAYS: STALE_DAYS,
  };
});
