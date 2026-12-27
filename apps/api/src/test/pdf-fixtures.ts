/**
 * Small, structurally valid PDFs built in code, so no real document is ever
 * committed. Text uses the standard Helvetica font, so it extracts reliably.
 */

export interface FixturePage {
  /** Lines of text, top to bottom. An empty string leaves a blank line (a paragraph gap). */
  lines?: string[];
  /** Draws a small grey image instead of (or as well as) text, like a scanned page. */
  image?: boolean;
}

export interface FixtureOptions {
  pages: FixturePage[];
  /**
   * Adds a standard security handler whose user password is not empty, as a
   * password-protected PDF has. Readers then need the password to open it.
   */
  passwordProtected?: boolean;
  /** Pads with a comment to exactly this many bytes. */
  size?: number;
}

const escapePdfString = (text: string) => text.replace(/[\\()]/g, (c) => `\\${c}`);

function contentStream(page: FixturePage): string {
  const parts: string[] = [];
  if (page.image) parts.push("q 400 0 0 500 100 150 cm /Im1 Do Q");
  if (page.lines && page.lines.length > 0) {
    parts.push("BT /F1 12 Tf 14 TL 72 740 Td");
    for (const line of page.lines) parts.push(`(${escapePdfString(line)}) Tj T*`);
    parts.push("ET");
  }
  return parts.join("\n");
}

export function buildPdf({ pages, passwordProtected = false, size }: FixtureOptions): Buffer {
  // Object numbers: 1 catalog, 2 pages, 3 font, 4 image, then per page: page, contents.
  const pageObject = (i: number) => 5 + i * 2;
  const objects = new Map<number, string>();
  objects.set(1, "<< /Type /Catalog /Pages 2 0 R >>");
  objects.set(
    2,
    `<< /Type /Pages /Kids [${pages.map((_, i) => `${pageObject(i)} 0 R`).join(" ")}] /Count ${pages.length} >>`,
  );
  objects.set(3, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  // A 2×2 greyscale image: enough to make an image-only page.
  objects.set(
    4,
    "<< /Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceGray /BitsPerComponent 8 /Length 4 >>\nstream\n\x80\x40\x40\x80\nendstream",
  );
  pages.forEach((page, i) => {
    const content = contentStream(page);
    objects.set(
      pageObject(i),
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${pageObject(i) + 1} 0 R /Resources << /Font << /F1 3 0 R >> /XObject << /Im1 4 0 R >> >> >>`,
    );
    objects.set(
      pageObject(i) + 1,
      `<< /Length ${Buffer.byteLength(content, "latin1")} >>\nstream\n${content}\nendstream`,
    );
  });
  const encryptObject = objects.size + 1;
  if (passwordProtected) {
    // RC4 40-bit, revision 2. The /U value is not what an empty password
    // produces, so readers ask for one.
    objects.set(
      encryptObject,
      `<< /Filter /Standard /V 1 /R 2 /Length 40 /P -4 /O <${"ab".repeat(32)}> /U <${"cd".repeat(32)}> >>`,
    );
  }

  const build = (padding: string) => {
    let body = `%PDF-1.7\n${padding}`;
    const offsets: number[] = [];
    for (const [number, object] of [...objects].sort(([a], [b]) => a - b)) {
      offsets[number] = Buffer.byteLength(body, "latin1");
      body += `${number} 0 obj\n${object}\nendobj\n`;
    }
    const xref = Buffer.byteLength(body, "latin1");
    const count = objects.size + 1;
    body += `xref\n0 ${count}\n0000000000 65535 f \n`;
    for (let n = 1; n < count; n++) body += `${String(offsets[n]).padStart(10, "0")} 00000 n \n`;
    const extra = passwordProtected
      ? ` /Encrypt ${encryptObject} 0 R /ID [<${"01".repeat(16)}> <${"01".repeat(16)}>]`
      : "";
    body += `trailer\n<< /Size ${count} /Root 1 0 R${extra} >>\nstartxref\n${xref}\n%%EOF\n`;
    return Buffer.from(body, "latin1");
  };

  const plain = build("");
  if (size === undefined || size <= plain.length) return plain;
  // "%" + filler + "\n". Offsets move, but xref entries have a fixed width,
  // so only startxref's digits can change the length; adjust once for that.
  let padded = build(`%${"x".repeat(size - plain.length - 2)}\n`);
  if (padded.length !== size) {
    padded = build(`%${"x".repeat(size - plain.length - 2 - (padded.length - size))}\n`);
  }
  return padded;
}

/** A one-page PDF with one line of text (optionally padded to `size` bytes). */
export function makePdf({
  text = "Hello from a test",
  size,
}: { text?: string; size?: number } = {}): Buffer {
  return buildPdf({ pages: [{ lines: [text] }], ...(size !== undefined && { size }) });
}

/** A multi-page PDF of readable prose, for processing tests and demos. */
export function makeTextPdf(pageCount: number, paragraphsPerPage = 3): Buffer {
  const sentence = (p: number, n: number) =>
    `Page ${p} paragraph ${n} explains one idea in plain words, so the chunker has sentences to split.`;
  return buildPdf({
    pages: Array.from({ length: pageCount }, (_, page) => ({
      lines: Array.from({ length: paragraphsPerPage }, (_, n) => [
        sentence(page + 1, n + 1),
        "It continues on a second line, and then the paragraph ends here.",
        "",
      ]).flat(),
    })),
  });
}
