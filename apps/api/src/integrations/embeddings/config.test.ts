import { pino } from "pino";
import { describe, expect, it } from "vitest";
import { loadEnv } from "../../config/env";
import {
  chunkSizeWarning,
  embeddingEnvSchema,
  loadEmbeddingConfig,
  resolveEmbeddingConfig,
  type EmbeddingConfig,
} from "./config";
import { createEmbeddingProvider } from "./create-embedding-provider";

const REQUIRED = {
  DATABASE_URL: "postgresql://pdf_chat:pdf_chat@localhost:5432/pdf_chat",
  JWT_SECRET: "a-random-looking-secret-of-forty-characters",
};
const KEY = "AIzaSy-test-SECRET-value-0123456789";

function resolve(vars: Record<string, string>, nodeEnv = "development") {
  return resolveEmbeddingConfig({ ...embeddingEnvSchema.parse(vars), NODE_ENV: nodeEnv });
}

function config(vars: Record<string, string>, nodeEnv = "development"): EmbeddingConfig {
  const { config, issues } = resolve(vars, nodeEnv);
  expect(issues).toEqual([]);
  return config as EmbeddingConfig;
}

describe("embedding configuration", () => {
  it("defaults to Ollama on this computer with qwen3-embedding:0.6b, no key needed", () => {
    expect(config({})).toMatchObject({
      provider: "ollama",
      model: "qwen3-embedding:0.6b",
      dimensions: 1024,
      baseUrl: "http://localhost:11434",
      apiKey: undefined,
      contextLength: 8192,
      maxInputTokens: 8192,
      client: { batchSize: 8, concurrency: 1, timeoutMs: 180_000, maxRetries: 4 },
    });
    expect(() => loadEnv(REQUIRED)).not.toThrow();
  });

  it("treats empty values as unset", () => {
    expect(resolve({ EMBEDDING_PROVIDER: "", EMBEDDING_MODEL: "" }).issues).toEqual([]);
    expect(config({ EMBEDDING_PROVIDER: "" }).provider).toBe("ollama");
  });

  it("can be turned off with none", () => {
    expect(resolve({ EMBEDDING_PROVIDER: "none" })).toEqual({ config: undefined, issues: [] });
    expect(resolve({ EMBEDDING_PROVIDER: "none", EMBEDDING_MODEL: "x" }).issues).toEqual([
      { path: "EMBEDDING_PROVIDER", message: expect.stringMatching(/EMBEDDING_MODEL/) as unknown },
    ]);
  });

  describe("ollama", () => {
    const paths = (vars: Record<string, string>) =>
      resolve({ EMBEDDING_PROVIDER: "ollama", ...vars }).issues.map((i) => i.path);

    it("applies Qwen3's instruction to questions only, and names it in the embedding space", () => {
      const { inputFormat } = config({});
      expect(inputFormat.format("How long is the warranty?", "query")).toBe(
        "Instruct: Given a web search query, retrieve relevant passages that answer the query\nQuery:How long is the warranty?",
      );
      expect(inputFormat.format("The warranty lasts two years.", "document")).toBe(
        "The warranty lasts two years.",
      );
      const provider = createEmbeddingProvider(config({}), {
        logger: pino({ level: "silent" }),
        nodeEnv: "development",
      });
      expect(provider.spaceId).toMatch(
        /provider=ollama\/endpoint=localhost%3A11434\/model=qwen3-embedding%3A0\.6b\/dimensions=1024\/input=qwen3-instruct-v1~[0-9a-f]{12}\//,
      );
    });

    it("gives localhost and 127.0.0.1 the same embedding space", () => {
      const space = (url: string) =>
        createEmbeddingProvider(config({ EMBEDDING_BASE_URL: url }), {
          logger: pino({ level: "silent" }),
          nodeEnv: "development",
        }).spaceId;
      expect(space("http://127.0.0.1:11434")).toBe(space("http://localhost:11434"));
    });

    it("keeps every text on this computer: local server only, no key, no cloud models", () => {
      expect(paths({ EMBEDDING_BASE_URL: "http://192.168.1.20:11434" })).toEqual([
        "EMBEDDING_BASE_URL",
      ]);
      expect(paths({ EMBEDDING_BASE_URL: "https://ollama.com" })).toContain("EMBEDDING_BASE_URL");
      expect(paths({ EMBEDDING_API_KEY: KEY })).toEqual(["EMBEDDING_API_KEY"]);
      for (const model of ["gpt-oss:120b-cloud", "gemma4:cloud", "qwen3-coder:480b-cloud"]) {
        expect(paths({ EMBEDDING_MODEL: model })).toEqual(["EMBEDDING_MODEL"]);
      }
    });

    it("wants the server itself, not its OpenAI-compatible /v1 address", () => {
      expect(paths({ EMBEDDING_BASE_URL: "http://localhost:11434/v1" })).toEqual([
        "EMBEDDING_BASE_URL",
      ]);
    });

    it("sets the context length, up to the model's 32K", () => {
      expect(config({ EMBEDDING_CONTEXT_LENGTH: "16384" })).toMatchObject({
        contextLength: 16384,
        maxInputTokens: 16384,
        maxBatchTokens: 16384,
      });
      expect(paths({ EMBEDDING_CONTEXT_LENGTH: "65536" })).toEqual(["EMBEDDING_CONTEXT_LENGTH"]);
      expect(
        resolve({
          EMBEDDING_PROVIDER: "gemini",
          EMBEDDING_API_KEY: KEY,
          EMBEDDING_CONTEXT_LENGTH: "4096",
        }).issues.map((i) => i.path),
      ).toEqual(["EMBEDDING_CONTEXT_LENGTH"]);
    });

    it("refuses a CHUNK_SIZE the context cannot hold, saying what would fit", () => {
      expect(() =>
        loadEnv({ ...REQUIRED, EMBEDDING_CONTEXT_LENGTH: "1024", CHUNK_SIZE: "2000" }),
      ).toThrow(
        /EMBEDDING_CONTEXT_LENGTH: 1024 tokens is too small for CHUNK_SIZE=2000[\s\S]*Set EMBEDDING_CONTEXT_LENGTH to 3072/,
      );
      expect(() => loadEnv({ ...REQUIRED, CHUNK_SIZE: "4000" })).not.toThrow();
    });

    it("shortens vectors only when asked", () => {
      expect(config({})).toMatchObject({ sendDimensions: false });
      expect(config({ EMBEDDING_DIMENSIONS: "256" })).toMatchObject({
        dimensions: 256,
        sendDimensions: true,
      });
      expect(paths({ EMBEDDING_DIMENSIONS: "2048" })).toEqual(["EMBEDDING_DIMENSIONS"]);
    });
  });

  describe("gemini", () => {
    it("defaults to gemini-embedding-2 at 768 dimensions", () => {
      expect(config({ EMBEDDING_PROVIDER: "gemini", EMBEDDING_API_KEY: KEY })).toMatchObject({
        provider: "gemini",
        model: "gemini-embedding-2",
        dimensions: 768,
        baseUrl: "https://generativelanguage.googleapis.com/v1beta",
        maxInputTokens: 8192,
        knownModel: true,
        client: { batchSize: 100, concurrency: 2, timeoutMs: 30_000, maxRetries: 4 },
      });
    });

    it("requires the API key", () => {
      expect(resolve({ EMBEDDING_PROVIDER: "gemini" }).issues).toEqual([
        { path: "EMBEDDING_API_KEY", message: "is required for Gemini" },
      ]);
    });

    it("knows gemini-embedding-001's smaller input limit", () => {
      expect(
        config({
          EMBEDDING_PROVIDER: "gemini",
          EMBEDDING_API_KEY: KEY,
          EMBEDDING_MODEL: "gemini-embedding-001",
        }),
      ).toMatchObject({ maxInputTokens: 2048, inputFormat: { id: "gemini-task-type-v1" } });
    });

    it.each([
      [{ EMBEDDING_MODEL: "text-embedding-004" }, "EMBEDDING_MODEL"],
      [{ EMBEDDING_DIMENSIONS: "64" }, "EMBEDDING_DIMENSIONS"],
      [{ EMBEDDING_DIMENSIONS: "4096" }, "EMBEDDING_DIMENSIONS"],
      [{ EMBEDDING_BATCH_SIZE: "500" }, "EMBEDDING_BATCH_SIZE"],
      [{ EMBEDDING_MAX_INPUT_TOKENS: "9000" }, "EMBEDDING_MAX_INPUT_TOKENS"],
    ])("rejects %j", (vars, path) => {
      const { issues } = resolve({ EMBEDDING_PROVIDER: "gemini", EMBEDDING_API_KEY: KEY, ...vars });
      expect(issues.map((i) => i.path)).toEqual([path]);
    });

    it("may lower the input limit", () => {
      expect(
        config({
          EMBEDDING_PROVIDER: "gemini",
          EMBEDDING_API_KEY: KEY,
          EMBEDDING_MAX_INPUT_TOKENS: "1000",
        }).maxInputTokens,
      ).toBe(1000);
    });
  });

  describe("openai-compatible", () => {
    it("defaults to OpenAI's text-embedding-3-small and requires its key", () => {
      expect(resolve({ EMBEDDING_PROVIDER: "openai-compatible" }).issues).toEqual([
        { path: "EMBEDDING_API_KEY", message: "is required for OpenAI" },
      ]);
      expect(
        config({ EMBEDDING_PROVIDER: "openai-compatible", EMBEDDING_API_KEY: KEY }),
      ).toMatchObject({
        model: "text-embedding-3-small",
        dimensions: 1536,
        sendDimensions: false,
        baseUrl: "https://api.openai.com/v1",
      });
    });

    it("sends dimensions only when shortening a model that supports it", () => {
      expect(
        config({
          EMBEDDING_PROVIDER: "openai-compatible",
          EMBEDDING_API_KEY: KEY,
          EMBEDDING_DIMENSIONS: "512",
        }),
      ).toMatchObject({ dimensions: 512, sendDimensions: true });
    });

    it("works with Ollama: no key, a known model with its prefixes and limits", () => {
      expect(
        config({
          EMBEDDING_PROVIDER: "openai-compatible",
          EMBEDDING_BASE_URL: "http://localhost:11434/v1/",
          EMBEDDING_MODEL: "embeddinggemma",
        }),
      ).toMatchObject({
        baseUrl: "http://localhost:11434/v1",
        apiKey: undefined,
        dimensions: 768,
        maxInputTokens: 2048,
        inputFormat: {
          id: expect.stringMatching(/^gemini-task-prefix-v1~[0-9a-f]{12}$/) as unknown,
        },
        knownModel: true,
      });
    });

    it("requires a model for a server other than OpenAI", () => {
      const { issues } = resolve({
        EMBEDDING_PROVIDER: "openai-compatible",
        EMBEDDING_BASE_URL: "http://localhost:11434/v1",
      });
      expect(issues.map((i) => i.path)).toEqual(["EMBEDDING_MODEL"]);
    });

    it("requires dimensions and input limit for a model it does not know", () => {
      const vars = {
        EMBEDDING_PROVIDER: "openai-compatible",
        EMBEDDING_BASE_URL: "http://localhost:11434/v1",
        EMBEDDING_MODEL: "my-custom-embedder",
      };
      expect(resolve(vars).issues.map((i) => i.path)).toEqual([
        "EMBEDDING_DIMENSIONS",
        "EMBEDDING_MAX_INPUT_TOKENS",
      ]);
      expect(
        config({ ...vars, EMBEDDING_DIMENSIONS: "384", EMBEDDING_MAX_INPUT_TOKENS: "512" }),
      ).toMatchObject({
        dimensions: 384,
        maxInputTokens: 512,
        knownModel: false,
        inputFormat: { id: "none" },
      });
    });

    it("refuses to change dimensions of a model that cannot shorten them", () => {
      const { issues } = resolve({
        EMBEDDING_PROVIDER: "openai-compatible",
        EMBEDDING_BASE_URL: "http://localhost:11434/v1",
        EMBEDDING_MODEL: "bge-m3",
        EMBEDDING_DIMENSIONS: "512",
      });
      expect(issues).toEqual([
        { path: "EMBEDDING_DIMENSIONS", message: expect.stringMatching(/must be 1024/) as unknown },
      ]);
    });

    it("refuses to send a key over plain http to another machine", () => {
      const { issues } = resolve({
        EMBEDDING_PROVIDER: "openai-compatible",
        EMBEDDING_BASE_URL: "http://embeddings.example.com/v1",
        EMBEDDING_MODEL: "bge-m3",
        EMBEDDING_API_KEY: KEY,
      });
      expect(issues.map((i) => i.path)).toEqual(["EMBEDDING_BASE_URL"]);
    });
  });

  describe("the fake provider", () => {
    it("is allowed in tests", () => {
      expect(config({ EMBEDDING_PROVIDER: "fake" }, "test")).toMatchObject({
        provider: "fake",
        model: "fake-lexical-v1",
        dimensions: 64,
      });
    });

    it.each(["production", "development"])("is refused when NODE_ENV=%s", (nodeEnv) => {
      const { config: resolved, issues } = resolve({ EMBEDDING_PROVIDER: "fake" }, nodeEnv);
      expect(resolved).toBeUndefined();
      expect(issues[0]?.message).toMatch(/automated tests only.*no understanding of meaning/);
    });

    it("is refused by the API's startup configuration in production", () => {
      expect(() =>
        loadEnv({
          ...REQUIRED,
          NODE_ENV: "production",
          JWT_SECRET: "x".repeat(40),
          EMBEDDING_PROVIDER: "fake",
        }),
      ).toThrow(/EMBEDDING_PROVIDER: "fake" is for automated tests only/);
    });

    it("cannot be built outside tests even with a hand-made configuration", () => {
      const fake = config({ EMBEDDING_PROVIDER: "fake" }, "test");
      const logger = pino({ level: "silent" });
      expect(() => createEmbeddingProvider(fake, { logger, nodeEnv: "production" })).toThrow(
        /automated tests only/,
      );
      expect(() => createEmbeddingProvider(fake, { logger, nodeEnv: "test" })).not.toThrow();
    });
  });

  it("reports every problem at startup without echoing values, the key above all", () => {
    const load = () =>
      loadEnv({
        ...REQUIRED,
        EMBEDDING_PROVIDER: "gemini",
        EMBEDDING_API_KEY: KEY,
        EMBEDDING_DIMENSIONS: "lots",
        EMBEDDING_TIMEOUT_MS: "5",
        EMBEDDING_BASE_URL: "ftp://example.com",
      });
    expect(load).toThrow(
      /EMBEDDING_DIMENSIONS[\s\S]*EMBEDDING_BASE_URL[\s\S]*EMBEDDING_TIMEOUT_MS/,
    );
    expect(load).not.toThrow(new RegExp(KEY));
    expect(load).not.toThrow(/lots|ftp/);
  });

  it("refuses an unknown provider", () => {
    expect(() => loadEnv({ ...REQUIRED, EMBEDDING_PROVIDER: "cohere" })).toThrow(
      /EMBEDDING_PROVIDER/,
    );
  });

  describe("loadEmbeddingConfig, for the learning tools", () => {
    it("needs only the embedding variables", () => {
      expect(
        loadEmbeddingConfig({ EMBEDDING_PROVIDER: "gemini", EMBEDDING_API_KEY: KEY }).model,
      ).toBe("gemini-embedding-2");
    });

    it("uses Ollama when nothing is set, and refuses none", () => {
      expect(loadEmbeddingConfig({}).provider).toBe("ollama");
      expect(() => loadEmbeddingConfig({ EMBEDDING_PROVIDER: "none" })).toThrow(/need a provider/);
    });

    it("refuses the fake outside tests", () => {
      expect(() => loadEmbeddingConfig({ EMBEDDING_PROVIDER: "fake" })).toThrow(
        /automated tests only/,
      );
    });
  });

  describe("chunkSizeWarning", () => {
    const ollama = () =>
      config({
        EMBEDDING_PROVIDER: "openai-compatible",
        EMBEDDING_BASE_URL: "http://localhost:11434/v1",
        EMBEDDING_MODEL: "embeddinggemma",
      });

    it("is silent when the chunk size fits", () => {
      expect(
        chunkSizeWarning(config({ EMBEDDING_PROVIDER: "gemini", EMBEDDING_API_KEY: KEY }), 1000),
      ).toBeUndefined();
      expect(chunkSizeWarning(ollama(), 1000)).toBeUndefined();
    });

    it("warns, with the largest size that fits, when it does not", () => {
      // embeddinggemma: 2048 tokens less a 20% margin = 1638, less the 7-token
      // document prefix: 1631 characters of non-Latin text.
      const warning = chunkSizeWarning(ollama(), 2000);
      expect(warning).toMatch(/CHUNK_SIZE=2000 characters may not fit embeddinggemma/);
      expect(warning).toMatch(/Set CHUNK_SIZE to 1631 or less/);
      expect(chunkSizeWarning(ollama(), 1631)).toBeUndefined();
      expect(chunkSizeWarning(ollama(), 1632)).toBeDefined();
    });
  });
});
