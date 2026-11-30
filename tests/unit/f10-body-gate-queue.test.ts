/**
 * Audit F10 pins: pre-auth body gate and queue backpressure.
 *
 * 1. setupPreAuthBodyGate rejects an unauthenticated non-local API POST
 *    before the body parsers buffer anything (the old order buffered up to
 *    bodyLimit for callers with no credentials). Bearer, local, session-
 *    carrying and HTML-navigation requests pass through to the real auth
 *    middleware untouched.
 * 2. RequestQueue bounds waiting tasks and rejects with QueueFullError;
 *    the error-helper maps it to a 503 with Retry-After.
 */
import { describe, it, expect, vi } from "vitest";

import { RequestQueue, QueueFullError } from "../../src/api/queue.js";
import {
  isQueueFullError,
  sendQueueFull,
} from "../../src/api/error-handler.js";
import { setupPreAuthBodyGate } from "../../src/api/middleware.js";
import { UI_SESSION_COOKIE } from "../../src/api/access.js";

describe("RequestQueue backpressure", () => {
  it("bounds queued tasks and throws QueueFullError", async () => {
    const q = new RequestQueue(1, 64, 2);
    let gate = () => {};
    const blocked = new Promise<void>((r) => (gate = r));
    const running = q.add(async () => {
      await blocked;
    }, "a");
    // One task holds the global token, the next two wait on the gate:
    // the fourth exceeds the waiting cap and rejects immediately.
    q.add(() => Promise.resolve("x"), "b");
    q.add(() => Promise.resolve("y"), "c");
    await expect(q.add(() => Promise.resolve("z"), "d")).rejects.toBeInstanceOf(
      QueueFullError,
    );
    gate();
    await running;
  });

  it("admits new work after the queue drains", async () => {
    const q = new RequestQueue(1, 64, 1);
    let gate = () => {};
    const blocked = new Promise<void>((r) => (gate = r));
    const running = q.add(async () => {
      await blocked;
    }, "a");
    q.add(() => Promise.resolve("x"), "b");
    await expect(q.add(() => Promise.resolve("y"), "c")).rejects.toBeInstanceOf(
      QueueFullError,
    );
    gate();
    await running;
    await expect(q.add(() => Promise.resolve("z"), "e")).resolves.toBe("z");
  });

  it("maps to a 503 with code queue_full via the error helpers", async () => {
    // Cap 0: every add rejects immediately.
    const q = new RequestQueue(1, 64, 0);
    let caught: unknown;
    try {
      await q.add(() => Promise.resolve("x"), "b");
    } catch (e) {
      caught = e;
    }
    expect(isQueueFullError(caught)).toBe(true);
    expect(isQueueFullError(new Error("other"))).toBe(false);
    const res = {
      setHeader: vi.fn(),
      status: vi.fn().mockReturnThis(),
      json: vi.fn(),
    };
    sendQueueFull(res as never, (caught as Error).message);
    expect(res.status).toHaveBeenCalledWith(503);
    expect(res.setHeader).toHaveBeenCalledWith("Retry-After", "5");
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        error: expect.objectContaining({ code: "queue_full" }),
      }),
    );
  });
});

describe("pre-auth body gate", () => {
  // Direct handler invocation: over-the-loopback HTTP is always a local
  // request, so the rejection leg needs a fabricated non-local socket.
  const apiKey = "secret-key-123";
  const gate = setupPreAuthBodyGate(apiKey);

  function fakeReq(overrides: Record<string, unknown> = {}) {
    return {
      path: "/v1/chat/completions",
      method: "POST",
      headers: {},
      socket: { remoteAddress: "192.0.2.9" },
      ...overrides,
    } as never as Parameters<typeof gate>[0];
  }

  function outcome(overrides: Record<string, unknown>) {
    const res = {
      statusCode: 0,
      status(code: number) {
        this.statusCode = code;
        return this;
      },
      json(_payload: unknown) {
        return this;
      },
    };
    let passed = false;
    gate(fakeReq(overrides), res as never, () => {
      passed = true;
    });
    return { status: res.statusCode, passedThrough: passed };
  }

  it("rejects an unauthenticated non-local POST without buffering", () => {
    const res = outcome({});
    expect(res.passedThrough).toBe(false);
    expect(res.status).toBe(401);
  });

  it("passes a valid Bearer request through to the parsers", () => {
    expect(
      outcome({ headers: { authorization: `Bearer ${apiKey}` } }).passedThrough,
    ).toBe(true);
  });

  it("passes local and session-carrier requests to the full middleware", () => {
    expect(
      outcome({
        socket: { remoteAddress: "127.0.0.1" },
        headers: { host: "localhost:3003" },
      }).passedThrough,
    ).toBe(true);
    expect(
      outcome({ headers: { cookie: `${UI_SESSION_COOKIE}=whatever` } })
        .passedThrough,
    ).toBe(true);
  });

  it("passes HTML navigation and the login/logout paths through", () => {
    expect(
      outcome({ method: "GET", headers: { accept: "text/html" } })
        .passedThrough,
    ).toBe(true);
    expect(outcome({ path: "/ui-login" }).passedThrough).toBe(true);
    expect(outcome({ path: "/ui-logout" }).passedThrough).toBe(true);
  });
});
