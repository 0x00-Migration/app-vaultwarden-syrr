// Vault Tools entry point (public/vault-tools/tools.js).
//
// Injected by src/server.ts into the web vault's HTML pages (same mechanism
// as the crypto shim). Adds one small floating button that links to the two
// new Vault Tools pages (/vault-stats, /vault-check). The pages themselves
// are served by the backend; this file only adds the link. It never touches
// the vault's data or its Angular app, and it does nothing inside iframes.
(function () {
  try {
    if (typeof window === 'undefined' || window.top !== window.self) return;
    if (document.getElementById('vault-tools-fab')) return;

    function build() {
      try {
        if (document.getElementById('vault-tools-fab')) return;
        var wrap = document.createElement('div');
        wrap.id = 'vault-tools-fab';
        wrap.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:9999;font:14px/1.4 system-ui,sans-serif;';
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.textContent = 'Vault tools';
        btn.style.cssText = 'background:#175ddc;color:#fff;border:0;border-radius:999px;padding:9px 16px;cursor:pointer;box-shadow:0 2px 8px rgba(0,0,0,.3);';
        var menu = document.createElement('div');
        menu.style.cssText = 'display:none;position:absolute;right:0;bottom:44px;background:#fff;border:1px solid #ddd;border-radius:8px;box-shadow:0 2px 12px rgba(0,0,0,.25);min-width:210px;overflow:hidden;';
        var links = [
          ['Vault statistics', '/vault-stats'],
          ['Duplicates & gaps', '/vault-check'],
        ];
        links.forEach(function (pair) {
          var a = document.createElement('a');
          a.textContent = pair[0];
          a.href = pair[1];
          a.style.cssText = 'display:block;padding:10px 14px;color:#175ddc;text-decoration:none;';
          a.addEventListener('mouseenter', function () { a.style.background = '#f0f4ff'; });
          a.addEventListener('mouseleave', function () { a.style.background = ''; });
          menu.appendChild(a);
        });
        btn.addEventListener('click', function () {
          menu.style.display = menu.style.display === 'none' ? 'block' : 'none';
        });
        wrap.appendChild(menu);
        wrap.appendChild(btn);
        document.body.appendChild(wrap);
      } catch (e) {
        // Never break the vault page.
      }
    }

    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', build);
    } else {
      build();
    }
  } catch (e) {
    // Never break the vault page.
  }
})();
