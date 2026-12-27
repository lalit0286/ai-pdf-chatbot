import type { Env } from "../config/env";
import type { FileStorage } from "./file-storage";
import { LocalFileStorage } from "./local-file-storage";

/**
 * The one place that knows which storage is in use. An S3-compatible driver
 * would be another case here, selected by STORAGE_DRIVER.
 */
export async function createFileStorage(
  env: Pick<Env, "STORAGE_DRIVER" | "STORAGE_LOCAL_DIR">,
): Promise<FileStorage> {
  switch (env.STORAGE_DRIVER) {
    case "local": {
      const storage = new LocalFileStorage(env.STORAGE_LOCAL_DIR);
      await storage.init();
      return storage;
    }
  }
}
