/** Longest display filename, in characters. */
export const FILENAME_MAX_LENGTH = 200;
/** Longest stored original filename, in characters. */
const ORIGINAL_MAX_LENGTH = 1024;

/**
 * Characters that are invisible or change how text around them is displayed:
 * C0/C1 controls, zero-width characters, and bidirectional overrides and
 * isolates (which can make "report\u202Efdp.exe" display as "reportexe.pdf").
 */
const INVISIBLE = /[\p{Cc}\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/gu;
/** Reserved in Windows filenames, and awkward in headers and shells. */
const RESERVED = /[<>:"|?*]/g;

function truncate(value: string, max: number): string {
  const chars = [...value];
  return chars.length <= max ? value : chars.slice(0, max).join("");
}

/**
 * The name shown in the UI and offered on download. Only for display: it is
 * never used to build a path (storage keys are random). Always ends in .pdf.
 */
export function cleanFilename(raw: string): string {
  // Browsers escape these three in multipart filenames (HTML form encoding).
  let name = raw.replaceAll("%22", '"').replace(/%0[AD]/gi, "");
  name = name.normalize("NFC").replace(INVISIBLE, "");
  // Some browsers send a full path ("C:\\Users\\ann\\report.pdf").
  name = name.split(/[/\\]/).at(-1) ?? "";
  name = name
    .replace(RESERVED, "_")
    .replace(/\s+/g, " ")
    .replace(/^[\s.]+|[\s.]+$/g, "");

  const stem = name.replace(/\.pdf$/i, "").replace(/[\s.]+$/, "") || "document";
  return `${truncate(stem, FILENAME_MAX_LENGTH - 4).trimEnd()}.pdf`;
}

/** The filename as sent, for audit. PostgreSQL text cannot hold NUL. */
export function originalFilename(raw: string): string {
  return truncate(raw.replaceAll("\u0000", ""), ORIGINAL_MAX_LENGTH);
}
