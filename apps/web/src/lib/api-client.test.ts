import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { ApiError, apiRequest } from "./api-client";

const schema = z.object({ id: z.string() });

function respondWith(body: string, status = 200) {
  const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response(body, { status }));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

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
});
