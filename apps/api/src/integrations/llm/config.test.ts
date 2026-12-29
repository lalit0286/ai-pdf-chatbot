import { buildAnswerMessages, NOT_FOUND_ANSWER, type GenerationEvent } from "@pdf-chat/ai-core";
import { describe, expect, it } from "vitest";
import { loadEnv } from "../../config/env";
import { llmEnvSchema, OLLAMA_CHAT_MODELS, resolveLLMConfig, type LLMConfig } from "./config";
import { createLLMProvider } from "./create-llm-provider";
import { createFakeLLM } from "./fake-llm";

const REQUIRED = {
  DATABASE_URL: "postgresql://pdf_chat:pdf_chat@localhost:5432/pdf_chat",
  JWT_SECRET: "a-random-looking-secret-of-forty-characters",
};

function resolve(vars: Record<string, string>, nodeEnv = "development") {
  return resolveLLMConfig({ ...llmEnvSchema.parse(vars), NODE_ENV: nodeEnv });
}

function config(vars: Record<string, string>, nodeEnv = "development"): LLMConfig {
  const { config, issues } = resolve(vars, nodeEnv);
  expect(issues).toEqual([]);
  return config as LLMConfig;
}

const paths = (vars: Record<string, string>, nodeEnv?: string) =>
  resolve(vars, nodeEnv).issues.map((issue) => issue.path);

describe("answer model configuration", () => {
  it("defaults to qwen3:4b on this computer, thinking on, no key", () => {
    expect(config({})).toEqual({
      provider: "ollama",
      model: "qwen3:4b",
      baseUrl: "http://localhost:11434",
      contextLength: 8192,
      maxOutputTokens: 2048,
      sampling: { temperature: 0.6, top_k: 20, top_p: 0.95 },
      think: true,
      idleTimeoutMs: 180_000,
      knownModel: true,
    });
    expect(() => loadEnv(REQUIRED)).not.toThrow();
  });

  it("keeps the catalog within what the model supports", () => {
    for (const [model, spec] of Object.entries(OLLAMA_CHAT_MODELS)) {
      expect(spec.maxOutputTokens, model).toBeLessThan(spec.maxContextLength);
    }
  });

  it("treats empty values as unset", () => {
    expect(config({ LLM_PROVIDER: "", LLM_MODEL: "", LLM_CONTEXT_LENGTH: "" }).model).toBe(
      "qwen3:4b",
    );
  });

  it("can be turned off with none, and says so if other settings are left behind", () => {
    expect(resolve({ LLM_PROVIDER: "none" })).toEqual({ config: undefined, issues: [] });
    expect(paths({ LLM_PROVIDER: "none", LLM_MODEL: "qwen3:4b" })).toEqual(["LLM_PROVIDER"]);
  });

  it("refuses an address that is not this computer: the passages must stay local", () => {
    expect(paths({ LLM_BASE_URL: "http://192.168.1.20:11434" })).toEqual(["LLM_BASE_URL"]);
    expect(paths({ LLM_BASE_URL: "https://ollama.com" })).toEqual(["LLM_BASE_URL"]);
    expect(config({ LLM_BASE_URL: "http://127.0.0.1:11500/" }).baseUrl).toBe(
      "http://127.0.0.1:11500",
    );
  });

  it("refuses the OpenAI-compatible path: it is the native API that streams done_reason", () => {
    expect(paths({ LLM_BASE_URL: "http://localhost:11434/v1" })).toEqual(["LLM_BASE_URL"]);
  });

  it("refuses Ollama cloud models, which send the text away", () => {
    expect(paths({ LLM_MODEL: "gpt-oss:120b-cloud" })).toEqual(["LLM_MODEL"]);
    expect(paths({ LLM_MODEL: "qwen3-coder:cloud" })).toEqual(["LLM_MODEL"]);
  });

  it("checks the context against the model and leaves room for the passages", () => {
    expect(config({ LLM_CONTEXT_LENGTH: "32768" }).contextLength).toBe(32768);
    expect(paths({ LLM_CONTEXT_LENGTH: "4096", LLM_MAX_OUTPUT_TOKENS: "3500" })).toEqual([
      "LLM_MAX_OUTPUT_TOKENS",
    ]);
    expect(() => llmEnvSchema.parse({ LLM_CONTEXT_LENGTH: "1000" })).toThrow();
    expect(paths({ LLM_MODEL: "tiny:1b", LLM_CONTEXT_LENGTH: "262144" })).toEqual([
      "LLM_CONTEXT_LENGTH",
    ]);
  });

  it("accepts a model the catalog does not know, with the model's own defaults", () => {
    expect(config({ LLM_MODEL: "llama3.2:3b" })).toMatchObject({
      model: "llama3.2:3b",
      maxOutputTokens: 1024,
      sampling: {},
      think: undefined,
      knownModel: false,
    });
  });

  it("lets LLM_TEMPERATURE override the model card's temperature only", () => {
    expect(config({ LLM_TEMPERATURE: "0.2" }).sampling).toEqual({
      temperature: 0.2,
      top_k: 20,
      top_p: 0.95,
    });
  });

  it("refuses the fake model outside automated tests", () => {
    expect(paths({ LLM_PROVIDER: "fake" })).toEqual(["LLM_PROVIDER"]);
    expect(config({ LLM_PROVIDER: "fake" }, "test").model).toBe("fake-llm");
    expect(() =>
      createLLMProvider(config({ LLM_PROVIDER: "fake" }, "test"), { nodeEnv: "production" }),
    ).toThrow(/automated tests only/);
  });

  it("fails at load with every problem named", () => {
    expect(() =>
      loadEnv({ ...REQUIRED, LLM_BASE_URL: "http://10.0.0.2:11434", LLM_MODEL: "x:cloud" }),
    ).toThrow(/LLM_BASE_URL[\s\S]*LLM_MODEL|LLM_MODEL[\s\S]*LLM_BASE_URL/);
  });
});

describe("fake answer model (tests only)", () => {
  const passages = [
    {
      filename: "lease.pdf",
      pageNumber: 4,
      text: "The tenant may keep one small dog. No painting.",
    },
    {
      filename: "lease.pdf",
      pageNumber: 3,
      text: "Either party may end it with three months' notice.",
    },
  ];

  async function run(question: string, maxOutputTokens = 256) {
    const events: GenerationEvent[] = [];
    for await (const event of createFakeLLM().generate(buildAnswerMessages(question, passages), {
      maxOutputTokens,
    }))
      events.push(event);
    return {
      events,
      text: events.map((e) => (e.type === "text" ? e.text : "")).join(""),
    };
  }

  it("thinks, then answers from the passage sharing the most words, with its citation", async () => {
    const { events, text } = await run("How much notice to end it?");
    expect(events[0]).toEqual({ type: "thinking" });
    expect(text).toBe("Either party may end it with three months' notice. [2]");
    expect(events.at(-1)).toMatchObject({ type: "done", finishReason: "stop" });
  });

  it("says not found when no passage shares a word", async () => {
    expect((await run("Quantum chromodynamics?")).text).toBe(NOT_FOUND_ANSWER);
  });

  it("stops at the output limit", async () => {
    const { events } = await run("How much notice to end it?", 2);
    expect(events.at(-1)).toMatchObject({ finishReason: "length" });
  });
});
