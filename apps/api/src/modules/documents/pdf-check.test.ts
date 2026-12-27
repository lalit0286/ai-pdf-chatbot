import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { describe, expect, it } from "vitest";
import { InvalidPdfError, PdfCheck } from "./pdf-check";

const VALID = Buffer.from("%PDF-1.7\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n");

/** Runs the bytes, split into chunks of `chunkSize`, through a PdfCheck. */
async function check(bytes: Buffer, maxBytes = 1024, chunkSize = 3): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for (let i = 0; i < bytes.length; i += chunkSize) chunks.push(bytes.subarray(i, i + chunkSize));
  const out: Buffer[] = [];
  await pipeline(
    Readable.from(chunks),
    new PdfCheck(maxBytes),
    new Writable({
      write(chunk: Buffer, _encoding, done) {
        out.push(chunk);
        done();
      },
    }),
  );
  return Buffer.concat(out);
}

async function reason(bytes: Buffer, maxBytes?: number): Promise<string> {
  const error: unknown = await check(bytes, maxBytes).then(
    () => null,
    (e: unknown) => e,
  );
  return error instanceof InvalidPdfError ? error.reason : `no InvalidPdfError: ${String(error)}`;
}

describe("PdfCheck", () => {
  it("passes a PDF through unchanged, even split into tiny chunks", async () => {
    expect((await check(VALID, 1024, 1)).equals(VALID)).toBe(true);
  });

  it("accepts trailing whitespace after %%EOF", async () => {
    await expect(check(Buffer.concat([VALID, Buffer.alloc(500, " ")]))).resolves.toBeDefined();
  });

  it("accepts a file of exactly the maximum size", async () => {
    await expect(check(VALID, VALID.length)).resolves.toBeDefined();
  });

  it.each([
    ["an empty file", Buffer.alloc(0), "empty"],
    ["text", Buffer.from("hello, this is not a pdf %%EOF"), "not_pdf"],
    ["a PNG", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), "not_pdf"],
    ["a signature not at byte 0", Buffer.concat([Buffer.from(" "), VALID]), "not_pdf"],
    ["fewer than 5 bytes", Buffer.from("%PD"), "not_pdf"],
    ["a PDF cut short", VALID.subarray(0, VALID.length - 10), "truncated"],
    ["%%EOF far from the end", Buffer.concat([VALID, Buffer.alloc(2000, "x")]), "truncated"],
  ])("rejects %s", async (_label, bytes, expected) => {
    expect(await reason(bytes, 4096)).toBe(expected);
  });

  it("rejects one byte over the maximum, mid-stream", async () => {
    expect(await reason(VALID, VALID.length - 1)).toBe("too_large");
  });
});
