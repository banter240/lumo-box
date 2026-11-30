/**
 * Shared raw-HTTP helpers for integration tests.
 *
 * `fetch` forbids setting the Host header, and the access-control tests
 * live from hostile/foreign Host, Origin and socket combinations — hence
 * one raw `http.request` wrapper instead of five per-file copies.
 */
import { request as httpRequest } from "http";
import type { RequestOptions } from "http";

export interface RawResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  location?: string;
  body: string;
}

export interface RawCallOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}

/** Raw HTTP call: every header we pass is forwarded verbatim. */
export function rawCall(
  baseUrl: string,
  path: string,
  opts: RawCallOptions = {},
): Promise<RawResponse> {
  const url = new URL(path, baseUrl);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname + url.search,
        method: opts.method ?? "GET",
        headers: opts.headers,
      } satisfies RequestOptions,
      (res) => {
        let body = "";
        res.on("data", (c) => (body += c));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            location: res.headers.location,
            body,
          }),
        );
      },
    );
    req.on("error", reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

/** Extract one Set-Cookie header by name from a raw response. */
export function cookieFrom(res: RawResponse, name: string): string | undefined {
  const setCookie = res.headers["set-cookie"];
  if (Array.isArray(setCookie)) {
    return setCookie.find((c) => c.startsWith(`${name}=`));
  }
  return undefined;
}
