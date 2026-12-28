/**
 * patchAppHrefHostRewrite: server-side bundle patch for the compiled
 * getAppHref (packages/shared/lib/apps/helper.ts).
 *
 * The minified shape (assets/static/5510.*.chunk.js, observed
 * 2026-12-04) derives sibling-app hosts by swapping the first hostname
 * label: on 127.0.0.1 that fabricates "lumo.0.0.1" — an invalid IPv4, so
 * Location.replace('/guest'...) throws. The patch wraps the domain part
 * of the g-array's first element in a ternary: on the hosts we serve
 * (localhost / *.localhost / IPs) the sibling-app host is our hostname;
 * foreign public domains keep upstream behavior.
 *
 * Earlier iterations of this fix regressed because tests only did string
 * containment against shapes that were themselves broken. The contract
 * here: the patched module body must parse and must evaluate to sane
 * URLs on every host class — checked by executing it via new Function.
 */

import { describe, expect, it } from "vitest";
import {
  patchAppHrefHostRewrite,
  patchRuntimeSri,
  stripHtmlScriptIntegrity,
} from "../../src/api/routes/webapp.js";

/** Faithful compiled module body of the real getAppHref (webpack "nO" export,
 * chunk 5510.*): one `let` declaration chain ending in the g-array, then the
 * template-literal return. Arguments: (to, appName, localID, location). */
const liveChunk = [
  "let o=arguments.length>3&&void 0!==arguments[3]?arguments[3]:l.A.location,",
  "{subdomain:d}=i.gn[t],",
  "{hostname:u,protocol:m,port:A}=c(o),",
  'p=u.lastIndexOf("."),f=u.indexOf("."),',
  'g=[[d,p!==f?u.substr(f+1):u].filter(r.A).join(".")+(A.length>0?`:${A}`:""),',
  '(0,s.NB)(""),(0,n.eG)(a),(0,s.NB)((0,n.qB)(e))].filter(r.A).join("/");',
  "return`${m}//${g}`}",
].join("");

/** Harness matching the bundle's import roles for one evaluation. */
function evaluate(
  patchedBody: string,
  args: {
    sub: string;
    hostname: string;
    port: string;
    proto?: string;
  },
): string {
  const fn = new Function(
    "e",
    "t",
    "a",
    "l",
    "i",
    "n",
    "s",
    "c",
    "r",
    "return (function(){" + patchedBody.slice(0, patchedBody.length - 1) + "})",
  );
  const inner = fn(
    "", // e (unused in body)
    "proton-lumo", // t (app name -> gn[t])
    "", // a (localID path input)
    { A: { location: {} } }, // l (window shim)
    {
      // i (APPS_CONFIGURATION)
      gn: {
        "proton-lumo": { subdomain: args.sub },
        "proton-account": { subdomain: "account" },
      },
    },
    {
      eG: (x: unknown) => String(x),
      qB: (x: string) => x.replace(/^\/+|\/+$/g, ""),
    }, // n (pathname helper)
    { NB: (x: string) => x.replace(/^\/+|\/+$/g, "") }, // s (strip slashes)
    (loc: { hostname: string }) => ({
      hostname: loc.hostname,
      protocol: "http:",
      port: args.port,
    }), // c (getSSOAppTargetLocation passthrough)
    { A: (x: unknown) => !!x }, // r (isTruthy filter fn)
  );
  return inner.call(
    undefined,
    "/guest", // e: to
    "proton-lumo", // t: appName
    "", // a: localID
    {
      hostname: args.hostname,
      protocol: args.proto ?? "http:",
      port: args.port,
    },
  );
}

/** Minifier form with the location fields copied into locals first. */
const memberChunk = [
  "let o=arguments.length>3&&void 0!==arguments[3]?arguments[3]:l.A.location,",
  "u=i.gn[t].subdomain,d=c(o),m=d.hostname,f=d.protocol,p=d.port,",
  'A=m.lastIndexOf("."),g=m.indexOf("."),',
  'h=[[u,A!==g?m.substr(g+1):m].filter(r.A).join(".")+(p.length>0?`:${p}`:""),',
  '(0,s.NB)(""),(0,n.eG)(a),(0,s.NB)((0,n.qB)(e))].filter(r.A).join("/");',
  "return`${f}//${h}`}",
].join("");

describe("patchAppHrefHostRewrite (execution contract)", () => {
  it("changes the compiled chunk", () => {
    expect(patchAppHrefHostRewrite(liveChunk)).not.toBe(liveChunk);
  });

  it("patches the member-assignment form and evaluates to our host", () => {
    const patched = patchAppHrefHostRewrite(memberChunk);
    expect(patched).not.toBe(memberChunk);
    expect(
      evaluate(patched, { sub: "lumo", hostname: "127.0.0.1", port: "18080" }),
    ).toBe("http://127.0.0.1:18080");
    expect(
      evaluate(patched, {
        sub: "lumo",
        hostname: "localhost",
        port: "18081",
      }),
    ).toBe("http://localhost:18081");
  });

  it("evaluates to OUR host on serving hosts (regression: lumo.127.0.0.1)", () => {
    const patched = patchAppHrefHostRewrite(liveChunk);
    expect(
      evaluate(patched, { sub: "lumo", hostname: "127.0.0.1", port: "18080" }),
    ).toBe("http://127.0.0.1:18080");
    expect(
      evaluate(patched, {
        sub: "lumo",
        hostname: "192.168.178.69",
        port: "3003",
      }),
    ).toBe("http://192.168.178.69:3003");
    expect(
      evaluate(patched, {
        sub: "account",
        hostname: "lumo.localhost",
        port: "18080",
      }),
    ).toBe("http://lumo.localhost:18080");
  });

  it("keeps upstream semantics on foreign public domains", () => {
    const patched = patchAppHrefHostRewrite(liveChunk);
    // app.lumo.proton.me: label swap -> lumo.lumo.proton.me (upstream logic)
    expect(
      evaluate(patched, {
        sub: "lumo",
        hostname: "app.lumo.proton.me",
        port: "",
      }),
    ).toBe("http://lumo.lumo.proton.me");
  });

  it("leaves chunks without the compiled getAppHref unchanged", () => {
    const other = 'let a="x".lastIndexOf(".");';
    expect(patchAppHrefHostRewrite(other)).toBe(other);
    const decoy = "{hostname:u,protocol:m,port:A}=c(o)";
    expect(patchAppHrefHostRewrite(decoy)).toBe(decoy);
  });
});

describe("patchRuntimeSri", () => {
  // Live shape from assets/static/runtime.d13dd714.js: webpack keeps the
  // dynamic chunks' sha384 hashes in a data object read by the loader
  // (n.integrity=u.sriHashes[c]). Emptying the table disables the
  // dynamic-chunk SRI gate with a minimal byte delta.
  const liveRuntime =
    'u.sriHashes={18:"sha384-LjHCZzhmyTyZH0z9RI",30:"sha384-Npc6twL0h8nX3dNjusw7q"}';

  it("empties the sriHashes table", () => {
    const patched = patchRuntimeSri(liveRuntime);
    expect(patched).toBe("u.sriHashes={}");
    expect(patched).toContain("sriHashes");
  });

  it("leaves runtimes without a sriHashes table untouched", () => {
    const other = 'n.integrity=u.foo[c],n.crossOrigin="anonymous")';
    expect(patchRuntimeSri(other)).toBe(other);
  });
});

describe("stripHtmlScriptIntegrity", () => {
  const liveHtml =
    '<script defer src="/assets/static/runtime.d13dd714.js" integrity="sha384-G+ysDVOaceCXVOxm" crossorigin="anonymous"></script>';

  it("strips integrity from script tags but keeps everything else", () => {
    const stripped = stripHtmlScriptIntegrity(liveHtml);
    expect(stripped).not.toContain("integrity=");
    expect(stripped).toContain('src="/assets/static/runtime.d13dd714.js"');
    expect(stripped).toContain('crossorigin="anonymous"');
    expect(stripped).toContain("<script");
    expect(stripped).toContain("</script>");
  });

  it("keeps non-script integrity attributes", () => {
    const css = '<link rel="stylesheet" href="/a.css" integrity="sha384-abc">';
    expect(stripHtmlScriptIntegrity(css)).toBe(css);
  });
});
