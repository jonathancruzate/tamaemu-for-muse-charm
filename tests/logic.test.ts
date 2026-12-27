import { describe, expect, test } from "bun:test";
import {
  CHUNK_SIZE,
  chunkCountFor,
  expectedChunkSize,
  inQuietHours,
  isStaleUpload,
  sizeMatches,
  unreferencedKeys,
  viewerAllowed,
} from "../server/src/logic";
import { isRetryableHttpStatus, withRetry } from "../client/src/retry";

describe("chunk math", () => {
  test("counts and tail sizes", () => {
    expect(chunkCountFor(0)).toBe(0);
    expect(chunkCountFor(1)).toBe(1);
    expect(chunkCountFor(8 * 1024 * 1024)).toBe(16);
    expect(expectedChunkSize(8 * 1024 * 1024, 15)).toBe(CHUNK_SIZE);
    expect(expectedChunkSize(CHUNK_SIZE + 10, 1)).toBe(10);
  });
});

describe("sizeMatches", () => {
  test("exact and header-sized dumps match, wrong model does not", () => {
    expect(sizeMatches(8 * 1024 * 1024, 8 * 1024 * 1024)).toBe(true);
    expect(sizeMatches(8 * 1024 * 1024 + 512, 8 * 1024 * 1024)).toBe(true);
    expect(sizeMatches(4 * 1024 * 1024, 8 * 1024 * 1024)).toBe(false);
    expect(sizeMatches(8 * 1024 * 1024, 0)).toBe(false);
  });
});

describe("quiet hours", () => {
  test("overnight window wraps", () => {
    expect(inQuietHours(23 * 60, "22:00", "07:00")).toBe(true);
    expect(inQuietHours(6 * 60, "22:00", "07:00")).toBe(true);
    expect(inQuietHours(12 * 60, "22:00", "07:00")).toBe(false);
    expect(inQuietHours(12 * 60, "12:00", "12:00")).toBe(false);
  });
});

describe("viewerAllowed", () => {
  test("owner and internal no-viewer lanes pass, other viewers do not", () => {
    expect(viewerAllowed({ isOwner: true })).toBe(true);
    expect(viewerAllowed(undefined)).toBe(true);
    expect(viewerAllowed({ isOwner: false })).toBe(false);
  });
});

describe("unreferencedKeys", () => {
  test("only keys referenced by neither new save nor backup are deleted", () => {
    expect(unreferencedKeys(["a", "b", "c", "b"], ["b", "d"])).toEqual(["a", "c"]);
    expect(unreferencedKeys([], ["a"])).toEqual([]);
    expect(unreferencedKeys(["a"], ["a"])).toEqual([]);
  });
});

describe("stale uploads", () => {
  test("older than a day is stale", () => {
    const now = 2_000_000_000_000;
    expect(isStaleUpload(now - 25 * 3600 * 1000, now)).toBe(true);
    expect(isStaleUpload(now - 3600 * 1000, now)).toBe(false);
  });
});

describe("withRetry", () => {
  const noSleep = async () => {};

  test("recovers from transient failures", async () => {
    let calls = 0;
    const result = await withRetry(
      async () => {
        calls++;
        if (calls < 3) throw new Error("dropped");
        return "ok";
      },
      { attempts: 3, sleep: noSleep },
    );
    expect(result).toBe("ok");
    expect(calls).toBe(3);
  });

  test("gives up after the attempt budget and rethrows the last error", async () => {
    let calls = 0;
    await expect(
      withRetry(
        async () => {
          calls++;
          throw new Error(`fail ${calls}`);
        },
        { attempts: 2, sleep: noSleep },
      ),
    ).rejects.toThrow("fail 2");
    expect(calls).toBe(2);
  });

  test("shouldRetry stops permanent failures immediately", async () => {
    let calls = 0;
    await expect(
      withRetry(
        async () => {
          calls++;
          throw new Error("permanent");
        },
        { attempts: 5, sleep: noSleep, shouldRetry: () => false },
      ),
    ).rejects.toThrow("permanent");
    expect(calls).toBe(1);
  });

  test("retryable HTTP statuses", () => {
    expect(isRetryableHttpStatus(500)).toBe(true);
    expect(isRetryableHttpStatus(429)).toBe(true);
    expect(isRetryableHttpStatus(404)).toBe(false);
    expect(isRetryableHttpStatus(403)).toBe(false);
  });
});
