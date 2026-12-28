import path from "node:path";
import type { VectorStore } from "@pdf-chat/ai-core";
import { z } from "zod";
import { MemoryVectorStore } from "./memory-vector-store";
import { openSqliteVectorStore } from "./sqlite-vector-store";

/**
 * Which vector store the API and the worker use. Both processes must point
 * at the same one: the worker writes vectors, and the API (Phase 8) searches
 * them.
 */
export const vectorStoreEnvShape = {
  /** "sqlite": a local file (development). "memory": automated tests only. */
  VECTOR_STORE: z.enum(["sqlite", "memory"]).default("sqlite"),
  /**
   * The SQLite file. Relative paths resolve against the working directory
   * (apps/api with the pnpm scripts), so the default is
   * apps/api/storage/vectors/vectors.sqlite, which git ignores.
   */
  VECTOR_STORE_PATH: z
    .string()
    .trim()
    .min(1)
    .default("storage/vectors/vectors.sqlite")
    .transform((value) => path.resolve(value)),
};

export const vectorStoreEnvSchema = z.object(vectorStoreEnvShape);
export type VectorStoreEnv = z.infer<typeof vectorStoreEnvSchema>;

/** Problems that stop startup. */
export function vectorStoreIssues(
  env: VectorStoreEnv & { NODE_ENV: string },
): { path: string; message: string }[] {
  if (env.VECTOR_STORE === "memory" && env.NODE_ENV !== "test") {
    return [
      {
        path: "VECTOR_STORE",
        message:
          '"memory" is for automated tests only (NODE_ENV=test): its vectors vanish on restart and ' +
          'the API and the worker cannot share it. Use "sqlite"',
      },
    ];
  }
  return [];
}

/** Startup warnings: allowed, but probably not what was meant. */
export function vectorStoreWarning(env: VectorStoreEnv & { NODE_ENV: string }): string | undefined {
  if (env.NODE_ENV === "production" && env.VECTOR_STORE === "sqlite") {
    return (
      "VECTOR_STORE=sqlite is a local development store: one machine only, no index (every search " +
      "reads all of the user's vectors). Use a real vector database adapter in production " +
      "(see docs/adding-a-vector-store.md)."
    );
  }
  return undefined;
}

/** Opens the configured store. The in-memory one is refused outside tests here too. */
export async function createVectorStore(
  env: VectorStoreEnv,
  nodeEnv: string,
): Promise<VectorStore> {
  if (env.VECTOR_STORE === "memory") {
    if (nodeEnv !== "test") {
      throw new Error("The in-memory vector store is for automated tests only (NODE_ENV=test)");
    }
    return new MemoryVectorStore();
  }
  return openSqliteVectorStore({ path: env.VECTOR_STORE_PATH });
}
