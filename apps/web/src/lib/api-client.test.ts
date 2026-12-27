import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { ApiError, apiRequest } from "./api-client";
import {
  applySession,
  getAccessToken,
  getSessionSnapshot,
  refreshSession,
  resetSessionForTests,
} from "./auth/session";

const schema = z.object({ id: z.string() });
const user = {
  id: "0193f1a2-0000-7000-8000-000000000001",
  name: "Ann",
  email: "ann@example.com",
  createdAt: "2026-12-27T00:00:00.000Z",
};
const unauthorized = '{"error":{"code":"UNAUTHORIZED","message":"Sign in","requestId":"r"}}';

const urlOf = (input: RequestInfo | URL) =>
  new URL(input instanceof Request ? input.url : input instanceof URL ? input.href : input);

function session(accessToken: string) {
  return JSON.stringify({ accessToken, tokenType: "Bearer", expiresIn: 900, user });
}

/** A fake API: /refresh issues "fresh-N"; other paths accept only the latest token. */
function fakeApi({ refreshWorks = true } = {}) {
  let issued = 0;
  const fetchMock = vi.fn<typeof fetch>((input, init) => {
    const url = urlOf(input);
    if (url.pathname === "/api/auth/refresh") {
      issued++;
      return Promise.resolve(
        refreshWorks
          ? new Response(session(`fresh-${issued}`))
          : new Response(unauthorized, { status: 401 }),
      );
    }
    const auth = new Headers(init?.headers).get("authorization");
    return Promise.resolve(
      auth === `Bearer fresh-${issued}` && issued > 0
        ? new Response('{"id":"a"}')
        : new Response(unauthorized, { status: 401 }),
    );
  });
  vi.stubGlobal("fetch", fetchMock);
  const refreshCalls = () =>
    fetchMock.mock.calls.filter(([input]) => urlOf(input).pathname === "/api/auth/refresh").length;
  return { fetchMock, refreshCalls };
}

function respondWith(body: string, status = 200) {
  const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response(body, { status }));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

beforeEach(() => resetSessionForTests());
afterEach(() => vi.unstubAllGlobals());

describe("apiRequest", () => {
  it("returns validated data and sends credentials", async () => {
    const fetchMock = respondWith('{"id":"a"}');
    await expect(apiRequest("/api/x", schema)).resolves.toEqual({ id: "a" });
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ credentials: "include" });
  });

  it("throws ApiError with the server's code", async () => {
    respondWith('{"error":{"code":"NOT_FOUND","message":"Gone","requestId":"r1"}}', 404);
    const error = await apiRequest("/api/x", schema).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 404, body: { code: "NOT_FOUND" } });
  });

  it("handles an HTML error page from a proxy", async () => {
    respondWith("<h1>Bad gateway</h1>", 502);
    await expect(apiRequest("/api/x", schema)).rejects.toThrow("Unexpected 502");
  });

  it("rejects a success body that breaks the contract", async () => {
    respondWith('{"id":1}');
    await expect(apiRequest("/api/x", schema)).rejects.toThrow(z.ZodError);
  });

  it("sends the access token as a Bearer header", async () => {
    const fetchMock = respondWith('{"id":"a"}');
    applySession(JSON.parse(session("tok-1")) as Parameters<typeof applySession>[0]);
    await apiRequest("/api/x", schema);
    expect(new Headers(fetchMock.mock.calls[0]?.[1]?.headers).get("authorization")).toBe(
      "Bearer tok-1",
    );
  });
});

describe("apiRequest on 401", () => {
  it("refreshes once and retries once", async () => {
    const { fetchMock, refreshCalls } = fakeApi();
    await expect(apiRequest("/api/x", schema)).resolves.toEqual({ id: "a" });
    expect(refreshCalls()).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(3); // request, refresh, retry
    expect(getAccessToken()).toBe("fresh-1");
  });

  it("shares one refresh between parallel 401s", async () => {
    const { refreshCalls } = fakeApi();
    const results = await Promise.all(
      Array.from({ length: 5 }, () => apiRequest("/api/x", schema)),
    );
    expect(results).toHaveLength(5);
    expect(refreshCalls()).toBe(1);
  });

  it("ends the session and throws when the refresh fails, without looping", async () => {
    const { fetchMock, refreshCalls } = fakeApi({ refreshWorks: false });
    const error = await apiRequest("/api/x", schema).catch((e: unknown) => e);
    expect(error).toMatchObject({ status: 401 });
    expect(refreshCalls()).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(2); // no retry without a token
    expect(getSessionSnapshot()).toEqual({ status: "unauthenticated", signedOut: false });
  });

  it("does not retry other errors", async () => {
    const fetchMock = respondWith(
      '{"error":{"code":"FORBIDDEN","message":"No","requestId":"r"}}',
      403,
    );
    await expect(apiRequest("/api/x", schema)).rejects.toMatchObject({ status: 403 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("refreshSession", () => {
  it("serializes refreshes through the cross-tab lock when available", async () => {
    fakeApi();
    const request = vi.fn((_name: string, task: () => Promise<unknown>) => task());
    vi.stubGlobal("navigator", { locks: { request } });
    await refreshSession();
    expect(request).toHaveBeenCalledWith("pdf-chat:refresh", expect.any(Function));
  });

  it("is unauthenticated, not stuck loading, when the API is unreachable", async () => {
    vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockRejectedValue(new TypeError("offline")));
    await expect(refreshSession()).resolves.toBeNull();
    expect(getSessionSnapshot().status).toBe("unauthenticated");
  });
});
