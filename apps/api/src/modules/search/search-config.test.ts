import { describe, expect, it } from "vitest";
import { loadEmbeddingConfig } from "../../integrations/embeddings/config";
import { resolveRetrievalSettings, retrievalEnvSchema } from "./search-config";

const env = (values: Record<string, string> = {}) => retrievalEnvSchema.parse(values);

describe("resolveRetrievalSettings", () => {
  it("uses the minimum score measured for qwen3-embedding:0.6b by default", () => {
    const ollama = loadEmbeddingConfig({});
    expect(ollama.model).toBe("qwen3-embedding:0.6b");
    expect(resolveRetrievalSettings(env(), ollama)).toEqual({
      topK: 5,
      minScore: 0.33,
      minScoreSource: "measured",
      maxContextTokens: 3000,
    });
  });

  it("does not apply the measured score to shortened vectors, which score differently", () => {
    const short = loadEmbeddingConfig({ EMBEDDING_DIMENSIONS: "512" });
    expect(resolveRetrievalSettings(env(), short)).toMatchObject({
      minScore: undefined,
      minScoreSource: "none",
    });
  });

  it("has no minimum for a model nobody measured", () => {
    const unmeasured = loadEmbeddingConfig({ EMBEDDING_MODEL: "bge-m3" });
    expect(resolveRetrievalSettings(env(), unmeasured).minScoreSource).toBe("none");
  });

  it("lets RETRIEVAL_MIN_SCORE win, and treats a blank one as unset", () => {
    const ollama = loadEmbeddingConfig({});
    expect(resolveRetrievalSettings(env({ RETRIEVAL_MIN_SCORE: "0.5" }), ollama)).toMatchObject({
      minScore: 0.5,
      minScoreSource: "environment",
    });
    expect(resolveRetrievalSettings(env({ RETRIEVAL_MIN_SCORE: "" }), ollama).minScore).toBe(0.33);
    expect(resolveRetrievalSettings(env({ RETRIEVAL_MIN_SCORE: "0" }), undefined).minScore).toBe(0);
  });

  it.each([
    { RETRIEVAL_MIN_SCORE: "1.5" },
    { RETRIEVAL_TOP_K: "0" },
    { RETRIEVAL_TOP_K: "21" },
    { RETRIEVAL_MAX_CONTEXT_TOKENS: "10" },
    { SEARCH_RATE_LIMIT_MAX: "0" },
  ])("refuses %j", (values) => {
    expect(retrievalEnvSchema.safeParse(values).success).toBe(false);
  });
});
