import { describe, expect, it } from "vitest";
import {
  createDocumentWithinQuota,
  findExistingStorageKeys,
  getStorageUsage,
  listStoredDocumentsAfter,
  searchDocuments,
} from "../src/repositories/documents";
import { createTestDocument, createUser, useTestDatabase } from "./helpers";

const db = useTestDatabase();

const newDocument = (name: string, fileSize: number) => ({
  filename: name,
  originalFilename: name,
  mimeType: "application/pdf",
  fileSize,
  storageKey: `documents/${crypto.randomUUID()}.pdf`,
});

describe("createDocumentWithinQuota", () => {
  it("inserts while within the quota and refuses beyond it", async () => {
    const user = await createUser(db);
    const first = await createDocumentWithinQuota(db, user.id, newDocument("a.pdf", 600), 1000);
    expect(first.status).toBe("created");
    const second = await createDocumentWithinQuota(db, user.id, newDocument("b.pdf", 401), 1000);
    expect(second).toEqual({ status: "quota_exceeded", usedBytes: 600 });
    const exact = await createDocumentWithinQuota(db, user.id, newDocument("c.pdf", 400), 1000);
    expect(exact.status).toBe("created");
    expect(await getStorageUsage(db, user.id)).toBe(1000);
  });

  it("serialises one user's concurrent inserts", async () => {
    const user = await createUser(db);
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        createDocumentWithinQuota(db, user.id, newDocument(`${i}.pdf`, 300), 1000),
      ),
    );
    expect(results.filter((r) => r.status === "created")).toHaveLength(3);
    expect(await getStorageUsage(db, user.id)).toBe(900);
  });
});

describe("searchDocuments", () => {
  it("is scoped to the user, newest first, and escapes LIKE wildcards", async () => {
    const ann = await createUser(db);
    const bob = await createUser(db);
    for (const name of ["50% off.pdf", "a_b.pdf", "axb.pdf", "back\\slash.pdf"]) {
      await createTestDocument(db, ann.id, name);
    }
    await createTestDocument(db, bob.id, "50% bob.pdf");

    const page = await searchDocuments(db, ann.id, { page: 1, pageSize: 2 });
    expect(page.total).toBe(4);
    expect(page.items.map((d) => d.filename)).toEqual(["back\\slash.pdf", "axb.pdf"]);

    const names = async (query: string) =>
      (await searchDocuments(db, ann.id, { page: 1, pageSize: 10, query })).items.map(
        (d) => d.filename,
      );
    expect(await names("%")).toEqual(["50% off.pdf"]);
    expect(await names("a_b")).toEqual(["a_b.pdf"]);
    expect(await names("\\")).toEqual(["back\\slash.pdf"]);
    expect(await names("A_B")).toEqual(["a_b.pdf"]);
  });

  it("filters by status", async () => {
    const ann = await createUser(db);
    const doc = await createTestDocument(db, ann.id);
    await db.document.update({ where: { id: doc.id }, data: { status: "READY" } });
    await createTestDocument(db, ann.id);
    const ready = await searchDocuments(db, ann.id, { page: 1, pageSize: 10, status: "READY" });
    expect(ready.items.map((d) => d.id)).toEqual([doc.id]);
  });
});

describe("cleanup helpers", () => {
  it("finds known keys and pages through every document", async () => {
    const ann = await createUser(db);
    const docs = await Promise.all([1, 2, 3].map(() => createTestDocument(db, ann.id)));
    const keys = new Set(docs.map((d) => d.storageKey));
    expect(await findExistingStorageKeys(db, [...keys, "documents/unknown.pdf"])).toEqual(keys);
    expect(await findExistingStorageKeys(db, [])).toEqual(new Set());

    const first = await listStoredDocumentsAfter(db, null, 2);
    const rest = await listStoredDocumentsAfter(db, first.at(-1)?.id ?? null, 2);
    expect([...first, ...rest].map((d) => d.storageKey).sort()).toEqual([...keys].sort());
  });
});
