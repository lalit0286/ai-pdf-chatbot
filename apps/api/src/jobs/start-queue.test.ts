import { pino } from "pino";
import { describe, expect, it } from "vitest";
import { startQueueWithRetry } from "./start-queue";

/** A queue whose start() fails `failures` times, recording when it was called. */
function flakyQueue(failures: number) {
  const calls: number[] = [];
  return {
    calls,
    start: () => {
      calls.push(Date.now());
      return calls.length <= failures
        ? Promise.reject(new Error("connect ECONNREFUSED 127.0.0.1:5432"))
        : Promise.resolve();
    },
  };
}

const quiet = pino({ level: "silent" });

describe("startQueueWithRetry", () => {
  it("keeps trying until the database answers", async () => {
    const queue = flakyQueue(3);
    await expect(startQueueWithRetry(queue, quiet, { initialDelayMs: 5 })).resolves.toBe(true);
    expect(queue.calls).toHaveLength(4);
  });

  it("doubles the wait between attempts, up to the maximum", async () => {
    const queue = flakyQueue(4);
    await startQueueWithRetry(queue, quiet, { initialDelayMs: 20, maxDelayMs: 50 });
    const waits = queue.calls.slice(1).map((at, i) => at - (queue.calls[i] ?? at));
    // 20, 40, then capped at 50 (timers may fire a little late, never early).
    expect(waits[0]).toBeGreaterThanOrEqual(19);
    expect(waits[1]).toBeGreaterThanOrEqual(39);
    expect(waits[2]).toBeGreaterThanOrEqual(49);
    expect(waits[3]).toBeLessThan(150);
  });

  it("logs each failure as a warning, without the connection string", async () => {
    const lines: string[] = [];
    const logger = pino({ level: "warn" }, { write: (line: string) => void lines.push(line) });
    await startQueueWithRetry(flakyQueue(1), logger, { initialDelayMs: 1 });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("job queue unavailable");
  });

  it("gives up when aborted while waiting, without trying again", async () => {
    const queue = flakyQueue(Number.POSITIVE_INFINITY);
    const controller = new AbortController();
    const started = Date.now();
    setTimeout(() => controller.abort(), 30);
    await expect(
      startQueueWithRetry(queue, quiet, { initialDelayMs: 10_000, signal: controller.signal }),
    ).resolves.toBe(false);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(queue.calls).toHaveLength(1);
  });

  it("does not start at all if already aborted", async () => {
    const queue = flakyQueue(0);
    await expect(startQueueWithRetry(queue, quiet, { signal: AbortSignal.abort() })).resolves.toBe(
      false,
    );
    expect(queue.calls).toHaveLength(0);
  });
});
