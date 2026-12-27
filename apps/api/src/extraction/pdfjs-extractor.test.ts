import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { buildPdf, makeTextPdf } from "../test/pdf-fixtures";
import { ExtractionAbortedError, PdfExtractionError, type ExtractionLimits } from "./pdf-extractor";
import { PdfjsExtractor } from "./pdfjs-extractor";

const LIMITS: ExtractionLimits = { maxPages: 50, timeoutMs: 20_000, maxTextChars: 1_000_000 };
const extractor = new PdfjsExtractor({ memoryLimitMb: 512 });

async function failure(data: Buffer, limits: Partial<ExtractionLimits> = {}, ex = extractor) {
  const error: unknown = await ex.extract(data, { ...LIMITS, ...limits }).then(
    () => null,
    (e: unknown) => e,
  );
  if (!(error instanceof PdfExtractionError))
    throw new Error(`expected a PdfExtractionError, got ${String(error)}`);
  return error;
}

/**
 * A PDF whose one content stream inflates from a few hundred kilobytes to
 * `megabytes` of text-drawing operators.
 */
function decompressionBomb(megabytes: number): Buffer {
  const pdf = buildPdf({ pages: [{ lines: ["x"] }] }).toString("latin1");
  const operators = Buffer.concat([
    Buffer.from("BT /F1 12 Tf 72 700 Td "),
    Buffer.alloc(megabytes * 1024 * 1024, "(AAAAAAAAAAAAAAAAAAAAAAAAAAAAAA) Tj "),
    Buffer.from(" ET"),
  ]);
  const compressed = deflateSync(operators, { level: 9 }).toString("latin1");
  return Buffer.from(
    pdf.replace(
      /<< \/Length \d+ >>\nstream\n[\s\S]*?\nendstream/,
      `<< /Length ${compressed.length} /Filter /FlateDecode >>\nstream\n${compressed}\nendstream`,
    ),
    "latin1",
  );
}

/** Writes a stand-in child script that misbehaves, to test containment. */
async function misbehavingChild(name: string, source: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "pdf-chat-child-"));
  const file = path.join(dir, `${name}.mjs`);
  await writeFile(file, source);
  return file;
}

describe("PdfjsExtractor", () => {
  it("extracts the text of a normal PDF, with metadata", async () => {
    const result = await extractor.extract(
      buildPdf({ pages: [{ lines: ["Hello (world)"] }] }),
      LIMITS,
    );
    expect(result.pageCount).toBe(1);
    expect(result.pages).toEqual([{ pageNumber: 1, text: "Hello (world)" }]);
    expect(result.metadata.pdfVersion).toBe("1.7");
  });

  it("extracts every page of a multi-page PDF, keeping paragraph breaks", async () => {
    const result = await extractor.extract(makeTextPdf(3, 2), LIMITS);
    expect(result.pageCount).toBe(3);
    expect(result.pages.map((p) => p.pageNumber)).toEqual([1, 2, 3]);
    const page2 = result.pages[1]?.text ?? "";
    expect(page2).toMatch(/^Page 2 paragraph 1 /);
    expect(page2.split("\n\n")).toHaveLength(2);
    expect(page2).toContain("\nIt continues on a second line");
  });

  it("returns empty text for image-only pages (the caller decides what that means)", async () => {
    const result = await extractor.extract(
      buildPdf({ pages: [{ image: true }, { image: true }] }),
      LIMITS,
    );
    expect(result.pageCount).toBe(2);
    expect(result.pages.map((p) => p.text)).toEqual(["", ""]);
  });

  it.each([
    ["garbage after the signature", Buffer.from("%PDF-1.7\nthis is not a pdf\n%%EOF")],
    ["a truncated file", makeTextPdf(2).subarray(0, 300)],
  ])("fails a corrupt PDF: %s", async (_label, data) => {
    expect((await failure(data)).reason).toBe("corrupt");
  });

  it("fails a password-protected PDF", async () => {
    const error = await failure(
      buildPdf({ pages: [{ lines: ["secret"] }], passwordProtected: true }),
    );
    expect(error.reason).toBe("password_protected");
  });

  it("refuses too many pages before reading them", async () => {
    const error = await failure(makeTextPdf(6, 1), { maxPages: 5 });
    expect(error.reason).toBe("too_many_pages");
    expect(error.detail).toBe("6 pages, limit 5");
  });

  it("stops at the text limit", async () => {
    expect((await failure(makeTextPdf(5), { maxTextChars: 1000 })).reason).toBe("too_much_text");
  });

  it("kills the child process at the time limit", async () => {
    const started = Date.now();
    expect((await failure(makeTextPdf(50), { timeoutMs: 5 })).reason).toBe("timeout");
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("contains a child that runs out of memory: only it dies", async () => {
    const script = await misbehavingChild(
      "oom",
      "process.once('message', () => { const hog = []; for (;;) hog.push(new Array(1e5).fill(1)); });",
    );
    const hungry = new PdfjsExtractor({ memoryLimitMb: 192, childScriptPath: script });
    expect((await failure(makeTextPdf(1), {}, hungry)).reason).toBe("too_complex");
  }, 30_000);

  it("kills a child stuck in a synchronous loop", async () => {
    const script = await misbehavingChild(
      "hang",
      "process.once('message', () => { for (;;) {} });",
    );
    const stuck = new PdfjsExtractor({ memoryLimitMb: 192, childScriptPath: script });
    const started = Date.now();
    expect((await failure(makeTextPdf(1), { timeoutMs: 500 }, stuck)).reason).toBe("timeout");
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it("stops at once when the caller aborts, and is not blamed on the file", async () => {
    const script = await misbehavingChild(
      "slow",
      "process.once('message', () => { for (;;) {} });",
    );
    const stuck = new PdfjsExtractor({ memoryLimitMb: 192, childScriptPath: script });
    const controller = new AbortController();
    const started = Date.now();
    setTimeout(() => controller.abort(), 200);
    await expect(
      stuck.extract(
        makeTextPdf(1),
        { ...LIMITS, timeoutMs: 60_000 },
        { signal: controller.signal },
      ),
    ).rejects.toBeInstanceOf(ExtractionAbortedError);
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it("survives a real decompression bomb and keeps working", async () => {
    const bomb = decompressionBomb(50);
    expect(bomb.length).toBeLessThan(500_000); // 50 MB of operators, compressed
    await extractor.extract(bomb, { ...LIMITS, timeoutMs: 30_000 }).catch((error: unknown) => {
      expect(error).toBeInstanceOf(PdfExtractionError);
    });
    expect((await extractor.extract(makeTextPdf(1), LIMITS)).pageCount).toBe(1);
  }, 60_000);

  it("leaves the caller's buffer untouched", async () => {
    const data = makeTextPdf(1);
    const before = Buffer.from(data);
    await extractor.extract(data, LIMITS);
    expect(data.equals(before)).toBe(true);
    expect(data.byteLength).toBe(before.byteLength);
  });
});
