import { describe, expect, it } from "vitest";
import { loadEnv } from "./env";

describe("loadEnv", () => {
  it("applies defaults when nothing is set", () => {
    expect(loadEnv({})).toMatchObject({
      NODE_ENV: "development",
      PORT: 4000,
      CORS_ORIGINS: ["http://localhost:3000"],
      TRUST_PROXY_HOPS: 0,
    });
  });

  it("parses a comma-separated origin list", () => {
    const env = loadEnv({ CORS_ORIGINS: "http://localhost:3000, https://app.example.com" });
    expect(env.CORS_ORIGINS).toEqual(["http://localhost:3000", "https://app.example.com"]);
  });

  it.each(["*", "https://app.example.com/", "app.example.com", ""])(
    "rejects %j as a CORS origin",
    (value) => {
      expect(() => loadEnv({ CORS_ORIGINS: value })).toThrow(/CORS_ORIGINS/);
    },
  );

  it("reports every problem without echoing the values", () => {
    const load = () => loadEnv({ PORT: "not-a-port", LOG_LEVEL: "shouty" });
    expect(load).toThrow(/PORT[\s\S]*LOG_LEVEL/);
    expect(load).not.toThrow(/not-a-port|shouty/);
  });
});
