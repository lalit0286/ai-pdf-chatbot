/**
 * A small, structurally valid one-page PDF, built in code so no real document
 * is ever committed. `size` pads it (with a comment line) to exactly that many
 * bytes, for limit tests.
 */
export function makePdf({
  text = "Hello from a test",
  size,
}: { text?: string; size?: number } = {}): Buffer {
  const content = `BT /F1 18 Tf 72 720 Td (${text.replace(/[()\\]/g, "")}) Tj ET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  const build = (padding: string) => {
    let body = `%PDF-1.7\n${padding}`;
    const offsets: number[] = [];
    objects.forEach((object, index) => {
      offsets.push(Buffer.byteLength(body));
      body += `${index + 1} 0 obj\n${object}\nendobj\n`;
    });
    const xref = Buffer.byteLength(body);
    body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
    for (const offset of offsets) body += `${String(offset).padStart(10, "0")} 00000 n \n`;
    body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
    return Buffer.from(body, "latin1");
  };

  const plain = build("");
  if (size === undefined || size <= plain.length) return plain;
  // "%" + filler + "\n" adds the difference; offsets move, but the width of
  // each xref entry is fixed, so only startxref's digits can change length.
  let padded = build(`%${"x".repeat(size - plain.length - 2)}\n`);
  if (padded.length !== size) {
    padded = build(`%${"x".repeat(size - plain.length - 2 - (padded.length - size))}\n`);
  }
  return padded;
}
