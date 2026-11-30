/**
 * Unit tests for RequestQueue
 *
 * Tests the p-queue wrapper that serializes API requests.
 */

import { describe, it, expect } from "vitest";
import { RequestQueue } from "../../src/api/queue.js";

describe("RequestQueue", () => {
  it("processes one request at a time", async () => {
    const queue = new RequestQueue(1);
    const order: number[] = [];

    const p1 = queue.add(async () => {
      order.push(1);
      await new Promise((r) => setTimeout(r, 50));
      order.push(2);
      return "first";
    });

    const p2 = queue.add(async () => {
      order.push(3);
      return "second";
    });

    const [r1, r2] = await Promise.all([p1, p2]);

    expect(r1).toBe("first");
    expect(r2).toBe("second");
    // Second task should not start until first completes
    expect(order).toEqual([1, 2, 3]);
  });

  it("reports correct size and pending", async () => {
    const queue = new RequestQueue(1);

    // Add a blocking task
    let resolve!: () => void;
    const blocker = new Promise<void>((r) => {
      resolve = r;
    });

    queue.add(() => blocker);
    queue.add(async () => {});

    // Give the queue a moment to start processing
    await new Promise((r) => setTimeout(r, 10));

    expect(queue.getPending()).toBe(1); // blocker is running
    expect(queue.getSize()).toBe(1); // second task is queued

    resolve();
    await queue.waitForIdle();

    expect(queue.getPending()).toBe(0);
    expect(queue.getSize()).toBe(0);
  });

  it("waitForIdle resolves when queue is empty", async () => {
    const queue = new RequestQueue(1);

    await queue.add(async () => "done");
    await queue.waitForIdle();

    expect(queue.getSize()).toBe(0);
    expect(queue.getPending()).toBe(0);
  });

  it("serializes tasks sharing a key", async () => {
    const queue = new RequestQueue(4);
    const order: string[] = [];

    const slow = queue.add(async () => {
      order.push("k:start");
      await new Promise((r) => setTimeout(r, 50));
      order.push("k:end");
      return "slow";
    }, "conv-1");

    const fast = queue.add(async () => {
      order.push("k2");
      return "fast";
    }, "conv-1");

    await Promise.all([slow, fast]);

    // Same lane: fast must wait for slow despite the generous global cap.
    expect(order).toEqual(["k:start", "k:end", "k2"]);
  });

  it("runs different keys in parallel up to the global cap", async () => {
    const queue = new RequestQueue(2);
    const order: string[] = [];
    let releaseBoth: () => void = () => {};
    const gate = new Promise<void>((r) => (releaseBoth = r));

    const mk = (name: string) =>
      queue.add(async () => {
        order.push(`${name}:start`);
        // Hold until the test releases both lanes at once.
        await gate;
        order.push(`${name}:end`);
        return name;
      }, `conv-${name}`);

    const firstTwoP = [mk("a"), mk("b")];
    // Let a and b actually enter their tasks.
    await new Promise((r) => setTimeout(r, 10));

    // Third key must wait: the global cap is 2 and both hold tokens.
    let thirdStarted = false;
    const third = queue.add(async () => {
      thirdStarted = true;
      return "third";
    }, "conv-third");

    // third is behind both a and b in FIFO order, cap full -> not started.
    expect(thirdStarted).toBe(false);
    expect(queue.getSize()).toBe(1);
    expect(queue.getPending()).toBe(2);

    releaseBoth();
    const firstTwo = await Promise.all(firstTwoP);
    expect(firstTwo).toEqual(["a", "b"]);
    expect(await third).toBe("third");
    expect(queue.getPending()).toBe(0);
  });

  it("keyless tasks share the global budget but never block each other", async () => {
    const queue = new RequestQueue(2);
    const started: number[] = [];

    const t1 = queue.add(async () => {
      started.push(1);
      await new Promise((r) => setTimeout(r, 30));
      return 1;
    });
    const t2 = queue.add(async () => {
      started.push(2);
      await new Promise((r) => setTimeout(r, 30));
      return 2;
    });

    await Promise.all([t1, t2]);
    expect(started.sort()).toEqual([1, 2]);
    await queue.waitForIdle();
    expect(queue.getPending()).toBe(0);
  });
});
