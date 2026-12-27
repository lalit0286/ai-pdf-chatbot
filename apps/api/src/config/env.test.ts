import { describe, expect, it } from "vitest";
import { loadEnv } from "./env";

const DATABASE_URL = "postgresql://pdf_chat:hunter2@localhost:5432/pdf_chat";

describe("loadEnv", () => {
  it("applies defaults when only the required variables are set", () => {
    expect(loadEnv({ DATABASE_URL })).toMatchObject({
      NODE_ENV: "development",
      PORT: 4000,
      CORS_ORIGINS: ["http://localhost:3000"],
      TRUST_PROXY_HOPS: 0,
      DATABASE_URL,
      DATABASE_READY_TIMEOUT_MS: 2_000,
    });
  });

  it("requires DATABASE_URL", () => {
    expect(() => loadEnv({})).toThrow(/DATABASE_URL/);
  });

  it.each(["mysql://u:hunter2@localhost/db", "not a url", "localhost:5432/pdf_chat"])(
    "rejects %j as DATABASE_URL without echoing it",
    (value) => {
      const load = () => loadEnv({ DATABASE_URL: value });
      expect(load).toThrow(/DATABASE_URL: must be a postgresql:\/\/ connection URL/);
      expect(load).not.toThrow(/hunter2|localhost/);
    },
  );

  it("accepts the postgres:// scheme too", () => {
    expect(loadEnv({ DATABASE_URL: "postgres://u@db.example.com/app" }).DATABASE_URL).toBe(
      "postgres://u@db.example.com/app",
    );
  });

  it("parses a comma-separated origin list", () => {
    const env = loadEnv({
      DATABASE_URL,
      CORS_ORIGINS: "http://localhost:3000, https://app.example.com",
    });
    expect(env.CORS_ORIGINS).toEqual(["http://localhost:3000", "https://app.example.com"]);
  });

  it.each(["*", "https://app.example.com/", "app.example.com", ""])(
    "rejects %j as a CORS origin",
    (value) => {
      expect(() => loadEnv({ DATABASE_URL, CORS_ORIGINS: value })).toThrow(/CORS_ORIGINS/);
    },
  );

  it("reports every problem without echoing the values", () => {
    const load = () => loadEnv({ DATABASE_URL, PORT: "not-a-port", LOG_LEVEL: "shouty" });
    expect(load).toThrow(/PORT[\s\S]*LOG_LEVEL/);
    expect(load).not.toThrow(/not-a-port|shouty/);
  });
});
