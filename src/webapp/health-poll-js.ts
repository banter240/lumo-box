/**
 * Inline browser-JS health poller fragments for the nav shell (E2).
 *
 * Two actions share the same "wait for /health to answer ok, then reload
 * the page" loop: the restart button and the update-apply POST. They
 * differ only in the retry budget and the timeout action.
 */

/** Poll /health every 500 ms until it answers ok, then reload; after
 * `maxTries` failed attempts run `onTimeout` (must end with `return;` or
 * equivalent). Expects to run inside a `.then(function(){ ... })` where a
 * `location.reload()` is the success path. */
export function reloadWhenHealthyJs(opts: {
  maxTries: number;
  onTimeout: string;
}): string {
  return (
    "var tries=0;(function poll(){tries++;" +
    `if(tries>${opts.maxTries}){${opts.onTimeout}return;}` +
    "setTimeout(function(){fetch('/health',{cache:'no-store'})" +
    ".then(function(r){if(r.ok){location.reload();}else{poll();}})" +
    ".catch(function(){poll();});},500);})();"
  );
}
