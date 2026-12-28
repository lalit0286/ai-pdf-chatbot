import type { VectorStore } from "@pdf-chat/ai-core";
import type { Logger } from "pino";
import type { Env } from "../../config/env";
import { createVectorStore, vectorStoreWarning } from "./config";

/** Opens the configured vector store for the API or the worker, and reports it. */
export async function openVectorStore(env: Env, logger: Logger): Promise<VectorStore> {
  const store = await createVectorStore(env, env.NODE_ENV);
  logger.info(
    {
      vectorStore: store.kind,
      ...(env.VECTOR_STORE === "sqlite" && { path: env.VECTOR_STORE_PATH }),
    },
    "vector store opened",
  );
  const warning = vectorStoreWarning(env);
  if (warning) logger.warn(warning);
  return store;
}
