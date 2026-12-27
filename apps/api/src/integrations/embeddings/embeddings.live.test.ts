// Live test against the REAL provider configured in the root .env. Costs
// money (a few hundred tokens) and sends the test sentences below to it.
// Never part of `pnpm check`: run it on purpose with
//
//   EMBEDDING_LIVE_TEST=1 pnpm test:embeddings:live
import { cosineSimilarity } from "@pdf-chat/ai-core";
import { pino } from "pino";
import { describe, expect, it } from "vitest";
import { loadEmbeddingConfig } from "./config";
import { createEmbeddingProvider } from "./create-embedding-provider";
import { describeProviderContract } from "./provider-contract";

const enabled = process.env["EMBEDDING_LIVE_TEST"] === "1";

describe.runIf(enabled)("live embedding provider", () => {
  const make = () => {
    const config = loadEmbeddingConfig(process.env);
    let requests = 0;
    const provider = createEmbeddingProvider(config, {
      logger: pino({ level: "silent" }),
      nodeEnv: "development",
    });
    // Count requests through the public interface: every non-empty call makes at least one.
    const counted = {
      ...provider,
      embedDocuments: (
        texts: readonly string[],
        options?: Parameters<typeof provider.embedDocuments>[1],
      ) =>
        provider.embedDocuments(texts, options).then((r) => {
          requests += r.stats.requests;
          return r;
        }),
      embedQuery: (text: string, options?: Parameters<typeof provider.embedQuery>[1]) =>
        provider.embedQuery(text, options).then((r) => {
          requests += r.stats.requests;
          return r;
        }),
    };
    return { provider: counted, requestCount: () => requests, close: async () => {} };
  };

  describeProviderContract("live", () => Promise.resolve(make()), { large: false });

  it("places a paraphrase closer than an unrelated sentence", async () => {
    const { provider } = make();
    const [cat, kitten, stocks] = (
      await provider.embedDocuments([
        "The cat sat on the mat.",
        "A kitten was resting on the rug.",
        "The stock market fell sharply today.",
      ])
    ).vectors as [number[], number[], number[]];
    expect(cosineSimilarity(cat, kitten)).toBeGreaterThan(cosineSimilarity(cat, stocks));
  }, 30_000);
});

describe.skipIf(enabled)("live embedding provider", () => {
  it.skip("set EMBEDDING_LIVE_TEST=1 to run against the configured provider", () => {});
});
