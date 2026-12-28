#!/usr/bin/env node
/**
 * Home Assistant ingress front for the box UI (/auth, /account, /config, /logs).
 *
 * The Supervisor reaches this listener on the ingress port and passes the
 * Kubernetes-style ingress headers. The box only trusts loopback requests
 * with a loopback Host header and its pages use root-absolute URLs, so this
 * forwards to the box's plain-HTTP listener as loopback and prefixes the
 * root-absolute URLs and redirects with the ingress path.
 */
import http from "node:http";
import { lockedValue } from "./locks.mjs";

const LISTEN_PORT = Number(process.env.INGRESS_PORT ?? 8099);
const BOX_PORT = Number(lockedValue("server.apiPort"));
// The Supervisor reaches the ingress port from its container address.
const SUPERVISOR_ADDRESS = process.env.INGRESS_ALLOW_ADDRESS ?? "172.30.32.2";

const INGRESS_PREFIX = /^\/api\/hassio_ingress\/[A-Za-z0-9_-]+$/;

// Box UI pages and the endpoints those pages call. Everything else stays
// closed: the box web app surface is disabled in the app config.
const PROXIED_PATH =
  /^\/(?:auth(?:\/|\?|$)|account(?:\?|$)|usage(?:\?|$)|config(?:\?|$)|logs(?:\?|$)|health(?:\?|$)|images\/[A-Za-z0-9-]+\.(?:png|jpg|gif|webp)(?:\?|$)|ui-log(?:in|out)(?:\?|$)|v1\/(?:config(?:\/(?:export|import))?|logs|restart|shutdown|update)(?:\?|$))/;

/** True for the box UI pages and the endpoints those pages call. */
export function isProxiedPath(path) {
  return PROXIED_PATH.test(path);
}

/** Root-absolute URL in page markup or inline script. */
const ROOT_URL =
  /(["'`])\/(auth|account|usage|config|logs|health|v1\/|status\.json)/g;

/** Rewrite root-absolute URLs the page uses to the ingress prefix. */
export function rewriteHtml(html, prefix) {
  return html.replace(ROOT_URL, `$1${prefix}/$2`);
}

/** Rewrite a root-absolute redirect target to the ingress prefix. */
export function rewriteLocation(location, prefix) {
  if (
    typeof location === "string" &&
    location.startsWith("/") &&
    !location.startsWith(`${prefix}/`)
  ) {
    return `${prefix}${location}`;
  }
  return location;
}

function proxy(req, res, targetPath, prefix) {
  const headers = {
    host: `127.0.0.1:${BOX_PORT}`,
    accept: req.headers.accept ?? "*/*",
  };
  if (req.headers["content-type"]) {
    headers["content-type"] = req.headers["content-type"];
  }
  if (req.headers["content-length"]) {
    headers["content-length"] = req.headers["content-length"];
  }
  // The box rejects a write whose Origin host differs from its Host header.
  // The browser's Origin names Home Assistant, so present the loopback origin.
  if (req.headers.origin) {
    headers.origin = `http://127.0.0.1:${BOX_PORT}`;
  }
  // Generated-image links must stay clickable in the panel: hand the box the
  // browser-facing host and the ingress prefix. The box's own UI gate still
  // sees the loopback host set above.
  headers["x-forwarded-host"] =
    String(req.headers["x-forwarded-host"] ?? "").split(",")[0].trim() ||
    String(req.headers.host ?? "").split(",")[0].trim();
  if (prefix) headers["x-forwarded-prefix"] = prefix;
  const upstream = http.request(
    {
      host: "127.0.0.1",
      port: BOX_PORT,
      method: req.method,
      path: targetPath,
      headers,
    },
    (up) => {
      const outHeaders = { ...up.headers };
      delete outHeaders["x-frame-options"];
      delete outHeaders["content-length"];
      if (outHeaders.location !== undefined) {
        outHeaders.location = rewriteLocation(outHeaders.location, prefix);
      }
      outHeaders["content-security-policy"] =
        "frame-ancestors 'self'; object-src 'none'";
      outHeaders["cache-control"] = "no-store";

      const isHtml = String(up.headers["content-type"] ?? "").includes(
        "text/html",
      );
      if (isHtml) {
        const chunks = [];
        up.on("data", (chunk) => chunks.push(chunk));
        up.on("end", () => {
          const body = rewriteHtml(
            Buffer.concat(chunks).toString("utf8"),
            prefix,
          );
          res.writeHead(up.statusCode ?? 502, outHeaders);
          res.end(body);
        });
        return;
      }
      res.writeHead(up.statusCode ?? 502, outHeaders);
      up.pipe(res);
    },
  );
  upstream.on("error", () => {
    res.writeHead(503, { "content-type": "text/plain" });
    res.end(
      "lumo-box is not running. Check the app options and the app log.\n",
    );
  });
  req.pipe(upstream);
}

function isSupervisor(req) {
  const address = String(req.socket.remoteAddress ?? "").replace(
    /^::ffff:/,
    "",
  );
  return address === SUPERVISOR_ADDRESS;
}

function handler(req, res) {
  if (!isSupervisor(req)) {
    res.writeHead(403, { "content-type": "text/plain" });
    res.end("Forbidden\n");
    return;
  }
  if (!req.headers["x-remote-user-id"]) {
    res.writeHead(403, { "content-type": "text/plain" });
    res.end("Forbidden\n");
    return;
  }
  // Newer Supervisors pass the user's group ids; the panel is admin-only,
  // so refuse a known non-admin user. An absent header means an older
  // Supervisor that gates the panel itself.
  const groups = req.headers["x-remote-user-groups"];
  if (
    groups !== undefined &&
    !String(groups).split(",").includes("system-admin")
  ) {
    res.writeHead(403, { "content-type": "text/plain" });
    res.end("Administrator only\n");
    return;
  }
  const prefix = String(req.headers["x-ingress-path"] ?? "");
  if (!INGRESS_PREFIX.test(prefix)) {
    res.writeHead(400, { "content-type": "text/plain" });
    res.end("Bad ingress path\n");
    return;
  }

  const path = req.url ?? "/";
  if (path === "/" || path === "") {
    res.writeHead(302, { location: `${prefix}/auth` });
    res.end();
    return;
  }
  if (path === "/status.json") {
    proxy(req, res, "/health", prefix);
    return;
  }
  if (isProxiedPath(path)) {
    proxy(req, res, path, prefix);
    return;
  }
  res.writeHead(404, { "content-type": "text/plain" });
  res.end("Not found\n");
}

if (import.meta.url === `file://${process.argv[1]}`) {
  http.createServer(handler).listen(LISTEN_PORT, () => {
    process.stdout.write(
      `[lumo-box] ingress front listening on ${LISTEN_PORT}.\n`,
    );
  });
}
