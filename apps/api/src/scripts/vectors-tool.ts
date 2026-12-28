// Shared setup for the vectors:* commands: configuration, database, vector
// store and (when configured) the embedding provider, exactly as the worker
// would build them.
import type { EmbeddingProvider, VectorStore } from "@pdf-chat/ai-core";
import { createDatabaseClient, type DatabaseClient } from "@pdf-chat/database";
import { pino } from "pino";
import { embeddingConfigFromEnv, loadEnv, type Env } from "../config/env";
import type { EmbeddingConfig } from "../integrations/embeddings/config";
import { createEmbeddingProvider } from "../integrations/embeddings/create-embedding-provider";
import { createVectorStore } from "../integrations/vector-store/config";
import { fail } from "./embedding-tool";

export interface VectorTools {
  env: Env;
  db: DatabaseClient;
  store: VectorStore;
  provider: EmbeddingProvider | undefined;
  config: EmbeddingConfig | undefined;
  close(): Promise<void>;
}

export async function openVectorTools({ verbose = false } = {}): Promise<VectorTools> {
  let env: Env;
  try {
    env = loadEnv(process.env);
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
  const config = embeddingConfigFromEnv(env);
  const logger = pino({ level: verbose ? "info" : "error" }, pino.destination(2));
  const provider = config
    ? createEmbeddingProvider(config, { logger, nodeEnv: env.NODE_ENV })
    : undefined;
  const store = await createVectorStore(env, env.NODE_ENV);
  const db = createDatabaseClient(env.DATABASE_URL);
  return {
    env,
    db,
    store,
    provider,
    config,
    async close() {
      await store.close();
      await db.$disconnect();
    },
  };
}

export function describeStore(env: Env): string {
  return env.VECTOR_STORE === "sqlite" ? `sqlite (${env.VECTOR_STORE_PATH})` : env.VECTOR_STORE;
}

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
