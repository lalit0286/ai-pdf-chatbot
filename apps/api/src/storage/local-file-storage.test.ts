import { readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { text } from "node:stream/consumers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTestStorage, type TestStorage } from "../test/test-storage";
import { StorageNotFoundError } from "./file-storage";

let t: TestStorage;
beforeEach(async () => {
  t = await createTestStorage();
});
afterEach(() => t.remove());

const incoming = () => readdir(path.join(t.dir, ".incoming"));

async function collect<T>(items: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of items) out.push(item);
  return out;
}

describe("LocalFileStorage", () => {
  it("saves, reads (whole and by range) and deletes", async () => {
    const size = await t.storage.save(
      "documents/a.pdf",
      Readable.from([Buffer.from("0123456789")]),
    );
    expect(size).toBe(10);
    expect(await text(await t.storage.read("documents/a.pdf"))).toBe("0123456789");
    expect(await text(await t.storage.read("documents/a.pdf", { start: 2, end: 4 }))).toBe("234");
    expect(await t.storage.exists("documents/a.pdf")).toBe(true);
    expect(await incoming()).toEqual([]);

    await t.storage.delete("documents/a.pdf");
    expect(await t.storage.exists("documents/a.pdf")).toBe(false);
    await expect(t.storage.delete("documents/a.pdf")).resolves.toBeUndefined(); // idempotent
    await expect(t.storage.read("documents/a.pdf")).rejects.toBeInstanceOf(StorageNotFoundError);
  });

  it("removes the partial file when the source fails", async () => {
    const failing = new Readable({
      read() {
        this.push(Buffer.from("partial"));
        this.destroy(new Error("boom"));
      },
    });
    await expect(t.storage.save("documents/b.pdf", failing)).rejects.toThrow("boom");
    expect(await incoming()).toEqual([]);
    expect(await t.storage.exists("documents/b.pdf")).toBe(false);
  });

  it("removes the partial file when aborted, even before it opened", async () => {
    const controller = new AbortController();
    controller.abort();
    const source = new Readable({ read() {} });
    await expect(
      t.storage.save("documents/c.pdf", source, { signal: controller.signal }),
    ).rejects.toThrow();
    // Give a late open the chance to happen, then look.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await incoming()).toEqual([]);
  });

  it.each([
    "../escape.pdf",
    "documents/../../escape.pdf",
    "/etc/passwd",
    "documents/./a.pdf",
    ".incoming/x.part",
    "documents\\a.pdf",
    "",
    "documents/",
    "documents/a b.pdf",
  ])("refuses the key %j", async (key) => {
    await expect(t.storage.save(key, Readable.from([Buffer.from("x")]))).rejects.toThrow(
      "Invalid storage key",
    );
    await expect(t.storage.read(key)).rejects.toThrow("Invalid storage key");
    await expect(t.storage.delete(key)).rejects.toThrow("Invalid storage key");
  });

  it("lists stored files but not uploads in progress, and lists those separately", async () => {
    await t.storage.save("documents/a.pdf", Readable.from([Buffer.from("aa")]));
    await writeFile(path.join(t.dir, ".incoming", "1234-abcd.part"), "half");

    const stored = await collect(t.storage.list("documents"));
    expect(stored.map(({ key, size }) => ({ key, size }))).toEqual([
      { key: "documents/a.pdf", size: 2 },
    ]);
    const parts = await collect(t.storage.listIncomplete());
    expect(parts.map((p) => p.key)).toEqual(["1234-abcd.part"]);

    await t.storage.deleteIncomplete("1234-abcd.part");
    expect(await incoming()).toEqual([]);
    await expect(t.storage.deleteIncomplete("../documents/a.pdf")).rejects.toThrow();
    expect(await readFile(path.join(t.dir, "documents/a.pdf"), "utf8")).toBe("aa");
  });
});
