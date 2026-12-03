// Butler-call handlers for Vaultwarden (public/dopame/bridge.js).
//
// Declarations live in acde.config.jsonc (`actions`); this file holds the
// handlers. The Butler action system does not exist in acdev 0.1.3 /
// SDK 0.1.3 yet, so this file cannot register itself: it exposes the
// handlers on window.__dopameBridge and a register() function that a later
// acdev release's loader snippet calls with the action module (see
// actions-pending/handlers.md for that snippet). This file is served as a
// plain script (injected into the web vault pages by src/server.ts); it is
// NOT bundled. It deliberately never names the action module, because
// `acdev check` scans this file and rejects imports of modules the
// platform does not provide yet.
//
// How the handlers work: the web vault's own encryption keys live only in
// the unlocked page, so a handler cannot build ciphers through the raw
// API. Instead each handler drives the web vault's own UI (routes +
// buttons + forms) — the same flows a user clicks through. Every step
// waits for its element with a timeout and returns a structured error naming
// the failed step, so a Butler call never hangs and a failure is diagnosable.
//
// The file is also require()-able in Node (UMD): the Node test exercises
// validateArgs() without a DOM; init() and the handlers are browser-only.

(function (root, factory) {
  var api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.__dopameBridge = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // Action metadata, mirroring acde.config.jsonc (used by validateArgs).
  var ACTIONS = {
    register_account: { required: ['email', 'masterPassword'], strings: ['email', 'masterPassword', 'name'] },
    create_login_item: { required: ['name', 'username', 'password'], strings: ['name', 'username', 'password', 'uri'] },
    create_secure_note: { required: ['name', 'text'], strings: ['name', 'text'] },
    lock_unlock_vault: { required: ['action'], strings: ['action', 'masterPassword'], enums: { action: ['lock', 'unlock'] } },
    create_organization: { required: ['name'], strings: ['name', 'billingEmail'] },
    share_item: { required: ['itemName', 'organizationName'], strings: ['itemName', 'organizationName'] },
  };

  function validateArgs(name, args) {
    var spec = ACTIONS[name];
    if (!spec) return { ok: false, error: { code: 'unknown_action', message: 'no such action: ' + name } };
    if (!args || typeof args !== 'object' || Array.isArray(args)) {
      return { ok: false, error: { code: 'bad_args', message: 'args must be an object' } };
    }
    for (var i = 0; i < spec.required.length; i++) {
      var key = spec.required[i];
      if (typeof args[key] !== 'string' || args[key].length === 0) {
        return { ok: false, error: { code: 'bad_args', message: 'missing or empty required field: ' + key } };
      }
    }
    for (var j = 0; j < spec.strings.length; j++) {
      var skey = spec.strings[j];
      if (args[skey] !== undefined && typeof args[skey] !== 'string') {
        return { ok: false, error: { code: 'bad_args', message: 'field must be a string: ' + skey } };
      }
    }
    if (spec.enums) {
      for (var ekey in spec.enums) {
        if (args[ekey] !== undefined && spec.enums[ekey].indexOf(args[ekey]) === -1) {
          return { ok: false, error: { code: 'bad_args', message: 'field ' + ekey + ' must be one of: ' + spec.enums[ekey].join(', ') } };
        }
      }
    }
    return { ok: true };
  }

  function err(code, message) {
    return { ok: false, error: { code: code, message: message } };
  }
  function okOut(output) {
    return { ok: true, output: output };
  }

  // --- DOM helpers (browser only; never called in Node) -------------------

  function sleep(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  }

  // Poll fn() until it returns a truthy value (or timeout). Returns the
  // value, or throws Error('timeout: ' + label).
  async function waitFor(fn, timeoutMs, label) {
    var deadline = Date.now() + (timeoutMs || 15000);
    var lastErr = null;
    while (Date.now() < deadline) {
      try {
        var value = fn();
        if (value) return value;
      } catch (e) { lastErr = e; }
      await sleep(250);
    }
    throw new Error('timeout waiting for: ' + label + (lastErr ? ' (' + lastErr.message + ')' : ''));
  }

  function isVisible(el) {
    if (!el) return false;
    var rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return false;
    var style = window.getComputedStyle(el);
    return style.visibility !== 'hidden' && style.display !== 'none';
  }

  // First visible <button> whose text contains `text` (case-insensitive).
  function findButton(text) {
    var needle = text.toLowerCase();
    var buttons = document.querySelectorAll('button');
    for (var i = 0; i < buttons.length; i++) {
      var b = buttons[i];
      if (!isVisible(b)) continue;
      var t = (b.textContent || '').trim().toLowerCase();
      if (t.indexOf(needle) !== -1) return b;
    }
    return null;
  }

  // Input/textarea for a form label: match a <label> by text, then its
  // `for` target, an input inside the same field container, or fall back
  // to placeholder / aria-label / name.
  function findInputByLabel(label) {
    var needle = label.toLowerCase();
    var labels = document.querySelectorAll('label');
    for (var i = 0; i < labels.length; i++) {
      var lab = labels[i];
      var t = (lab.textContent || '').trim().toLowerCase();
      if (t.indexOf(needle) === -1) continue;
      if (lab.htmlFor) {
        var byId = document.getElementById(lab.htmlFor);
        if (byId && (byId.tagName === 'INPUT' || byId.tagName === 'TEXTAREA')) return byId;
      }
      var container = lab.parentElement;
      if (container) {
        var inner = container.querySelector('input, textarea');
        if (inner) return inner;
      }
    }
    var fields = document.querySelectorAll('input, textarea');
    for (var j = 0; j < fields.length; j++) {
      var f = fields[j];
      var hay = ((f.getAttribute('placeholder') || '') + ' ' + (f.getAttribute('aria-label') || '') + ' ' + (f.getAttribute('name') || '')).toLowerCase();
      if (hay.indexOf(needle) !== -1) return f;
    }
    return null;
  }

  // Set a field the way Angular notices it (native setter + input event).
  function setInputValue(el, value) {
    var proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    var setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
    setter.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function go(route) {
    // The web vault uses hash routing: #/vault, #/register, #/lock, ...
    if (window.location.hash !== '#/' + route) window.location.hash = '#/' + route;
  }

  async function clickButton(text, timeoutMs) {
    var btn = await waitFor(function () { return findButton(text); }, timeoutMs || 15000, 'button "' + text + '"');
    btn.click();
    return btn;
  }

  async function fillField(label, value, timeoutMs) {
    var input = await waitFor(function () { return findInputByLabel(label); }, timeoutMs || 15000, 'field "' + label + '"');
    setInputValue(input, value);
    return input;
  }

  // --- handlers -----------------------------------------------------------

  async function registerAccount(args) {
    var v = validateArgs('register_account', args);
    if (!v.ok) return v;
    try {
      go('register');
      await fillField('Email', args.email);
      await fillField('Master password', args.masterPassword);
      var confirm = findInputByLabel('Confirm master password');
      if (confirm) setInputValue(confirm, args.masterPassword);
      if (args.name) {
        var nameField = findInputByLabel('Name');
        if (nameField) setInputValue(nameField, args.name);
      }
      await clickButton('Create account');
      await waitFor(function () {
        return window.location.hash.indexOf('#/vault') === 0 || window.location.hash.indexOf('#/login') === 0
          ? true : null;
      }, 30000, 'vault or login page after registration');
      return okOut({ email: args.email, created: true });
    } catch (e) {
      return err('ui_failed', 'register_account: ' + e.message);
    }
  }

  async function openAddItemDialog(typeLabel) {
    go('vault');
    await clickButton('New item');
    await waitFor(function () {
      return document.querySelector('vault-add-item-dialog') || findButton(typeLabel);
    }, 15000, 'add-item dialog');
    var typeBtn = findButton(typeLabel);
    if (typeBtn) typeBtn.click();
    // The cipher form is open once the Name field exists.
    await waitFor(function () { return findInputByLabel('Name'); }, 15000, 'cipher form');
  }

  async function createLoginItem(args) {
    var v = validateArgs('create_login_item', args);
    if (!v.ok) return v;
    try {
      await openAddItemDialog('Login');
      await fillField('Name', args.name);
      await fillField('Username', args.username);
      await fillField('Password', args.password);
      if (args.uri) {
        var uri = findInputByLabel('URI');
        if (uri) setInputValue(uri, args.uri);
      }
      await clickButton('Save');
      await waitFor(function () {
        return !document.querySelector('vault-add-item-dialog') ? true : null;
      }, 15000, 'add-item dialog to close');
      return okOut({ name: args.name, created: true });
    } catch (e) {
      return err('ui_failed', 'create_login_item: ' + e.message);
    }
  }

  async function createSecureNote(args) {
    var v = validateArgs('create_secure_note', args);
    if (!v.ok) return v;
    try {
      await openAddItemDialog('Secure note');
      await fillField('Name', args.name);
      var notes = findInputByLabel('Notes');
      if (!notes) throw new Error('notes field not found');
      setInputValue(notes, args.text);
      await clickButton('Save');
      await waitFor(function () {
        return !document.querySelector('vault-add-item-dialog') ? true : null;
      }, 15000, 'add-item dialog to close');
      return okOut({ name: args.name, created: true });
    } catch (e) {
      return err('ui_failed', 'create_secure_note: ' + e.message);
    }
  }

  async function lockUnlockVault(args) {
    var v = validateArgs('lock_unlock_vault', args);
    if (!v.ok) return v;
    try {
      if (args.action === 'lock') {
        go('lock');
        try {
          await waitFor(function () { return findInputByLabel('Master password'); }, 5000, 'lock page password field');
        } catch (e) {
          // Visiting #/lock while unlocked redirects away; use the Lock button.
          await clickButton('Lock');
          await waitFor(function () { return findInputByLabel('Master password'); }, 15000, 'lock page password field');
        }
        return okOut({ action: 'lock', locked: true });
      }
      // unlock
      if (!args.masterPassword) return err('bad_args', 'masterPassword is required for unlock');
      go('lock');
      await fillField('Master password', args.masterPassword);
      await clickButton('Unlock');
      await waitFor(function () {
        return window.location.hash.indexOf('#/vault') === 0 ? true : null;
      }, 30000, 'vault page after unlock');
      return okOut({ action: 'unlock', locked: false });
    } catch (e) {
      return err('ui_failed', 'lock_unlock_vault: ' + e.message);
    }
  }

  async function createOrganization(args) {
    var v = validateArgs('create_organization', args);
    if (!v.ok) return v;
    try {
      go('create-organization');
      await fillField('Organization name', args.name);
      if (args.billingEmail) {
        var billing = findInputByLabel('Billing email');
        if (billing) setInputValue(billing, args.billingEmail);
      }
      var save = findButton('Save') || findButton('Create organization');
      if (!save) throw new Error('submit button not found');
      save.click();
      await waitFor(function () {
        return window.location.hash.indexOf('#/organizations') === 0 ? true : null;
      }, 30000, 'organizations page after creation');
      return okOut({ name: args.name, created: true });
    } catch (e) {
      return err('ui_failed', 'create_organization: ' + e.message);
    }
  }

  async function shareItem(args) {
    var v = validateArgs('share_item', args);
    if (!v.ok) return v;
    try {
      go('vault');
      await waitFor(function () { return findButton('New item'); }, 15000, 'vault list');
      // Find the item row by name and open it.
      var rows = document.querySelectorAll('a, button, [role="row"], tr');
      var target = null;
      for (var i = 0; i < rows.length; i++) {
        var text = (rows[i].textContent || '').trim();
        if (text.indexOf(args.itemName) !== -1) { target = rows[i]; break; }
      }
      if (!target) throw new Error('item not found in vault list: ' + args.itemName);
      target.click();
      await clickButton('Share');
      await waitFor(function () { return findInputByLabel('Organization') || findButton(args.organizationName); }, 15000, 'share dialog');
      var orgBtn = findButton(args.organizationName);
      if (orgBtn) orgBtn.click();
      var save = findButton('Save') || findButton('Share');
      if (!save) throw new Error('share confirm button not found');
      save.click();
      await sleep(1500);
      return okOut({ itemName: args.itemName, organizationName: args.organizationName, shared: true });
    } catch (e) {
      return err('ui_failed', 'share_item: ' + e.message);
    }
  }

  var HANDLERS = {
    register_account: registerAccount,
    create_login_item: createLoginItem,
    create_secure_note: createSecureNote,
    lock_unlock_vault: lockUnlockVault,
    create_organization: createOrganization,
    share_item: shareItem,
  };

  // Register the handlers with the Butler action system. The action
  // module is passed in by the loader snippet (see
  // actions-pending/handlers.md) once a later acdev release provides it;
  // this file never imports it itself, so `acdev check` on 0.1.3 accepts
  // the file. Until then the handlers stay parked on window.__dopameBridge.
  function register(actionsModule) {
    var actions = actionsModule && (actionsModule.actions || actionsModule.default);
    if (!actions || typeof actions.handle !== 'function') {
      throw new Error('register() needs the action module (an object with handle())');
    }
    for (var name in HANDLERS) {
      (function (n) {
        actions.handle(n, async function (args) {
          var v = validateArgs(n, args);
          if (!v.ok) return v;
          return HANDLERS[n](args);
        });
      })(name);
    }
    // eslint-disable-next-line no-console
    console.log('[vaultwarden] bridge: registered 6 actions');
  }

  return { version: 1, ACTIONS: ACTIONS, validateArgs: validateArgs, HANDLERS: HANDLERS, register: register };
});

// No autostart: the bridge only exposes its API. Registration happens
// through register() once the platform provides the action module (see
// actions-pending/handlers.md).
