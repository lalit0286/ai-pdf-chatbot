import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { LocalFileStorage } from "../storage/local-file-storage";

export interface TestStorage {
  storage: LocalFileStorage;
  dir: string;
  remove: () => Promise<void>;
}

/** Local storage in a fresh temporary directory, never the real one. */
export async function createTestStorage(): Promise<TestStorage> {
  const dir = await mkdtemp(path.join(tmpdir(), "pdf-chat-storage-"));
  const storage = new LocalFileStorage(dir);
  await storage.init();
  return { storage, dir, remove: () => rm(dir, { recursive: true, force: true }) };
}
