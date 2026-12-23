/**
 * Inline browser-JS toast helper (SSOT).
 *
 * Two surfaces inject the same toast implementation into pages:
 * - `api/web-ui.ts` (WEB_HELPERS, the /auth, /config, /logs BIND scripts)
 * - `webapp/nav-shell.ts` (ACTION_BINDINGS inside the shadow-root nav)
 *
 * Both used to carry a byte-identical copy. The nav variant also works
 * without a `#toast-container` (console fallback) because the nav host
 * may be mounted on pages that have no toast element; the web variant
 * stays silent there. That single branch is the only difference, so the
 * shared fragment takes it as an option.
 */

/** Function expression body: `function(msg, ok) { ... }`. */
export function toastImplJs(opts: { consoleFallback?: boolean } = {}): string {
  const missing = opts.consoleFallback
    ? "if(!c){ok?console.log(msg):console.warn(msg);return;}"
    : "if(!c)return;";
  return (
    `function(msg,ok){var c=document.getElementById('toast-container');${missing}` +
    "var el=document.createElement('div');el.className='toast '+(ok?'ok':'err');" +
    "el.textContent=msg;el.title='Click to copy, then close';var gone=false;" +
    "function bye(){if(gone)return;gone=true;el.style.opacity='0';" +
    "el.style.transform='translateX(100%)';setTimeout(function(){el.remove();},300);}" +
    "el.addEventListener('click',function(){try{navigator.clipboard.writeText(msg);}catch(e){}bye();});" +
    "c.appendChild(el);if(ok)setTimeout(bye,4500);}"
  );
}

/** The WEB_HELPERS fragment defining `window.__ltToast` for page scripts. */
export const WEB_TOAST_HELPERS_JS = `(function(){window.__ltToast=${toastImplJs()};})();`;
