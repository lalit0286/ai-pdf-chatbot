// Learning tool: shows how a PDF becomes chunks, with no database, server or
// .env needed. It runs the same extractor, cleaning and chunker as the worker.
//
//   pnpm chunk:pdf <file.pdf> [--size 1000] [--overlap 150] [--length characters|tokens]
//                  [--page N] [--limit N] [--raw] [--stats-only]
//
// Overlap is printed dimmed: the start of a chunk that repeats the end of the
// previous one.
import { readFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs, styleText } from "node:util";
import {
  chunkPages,
  cleanText,
  DEFAULT_CHUNKING,
  characters,
  inspectTextLayer,
  InvalidChunkingSettingsError,
  validateChunkingSettings,
  type Chunk,
  tokenEstimate,
  type LengthMeasure,
} from "@pdf-chat/ai-core";
import { PdfExtractionError } from "../extraction/pdf-extractor";
import { PdfjsExtractor } from "../extraction/pdfjs-extractor";

const USAGE = `Usage: pnpm chunk:pdf <file.pdf> [options]

Options:
  --size N         largest chunk (default ${DEFAULT_CHUNKING.size})
  --overlap N      how much of each chunk the next one repeats (default ${DEFAULT_CHUNKING.overlap})
  --length UNIT    "characters" (default) or "tokens" (a deliberately high estimate of an
                   embedding model's tokens; see "Token counting" in the README)
  --page N         only show chunks from page N
  --limit N        show at most N chunks (statistics still cover all of them)
  --raw            also print each page's text before and after cleaning
  --stats-only     print the statistics only
  --help           show this help`;

const LENGTHS: Record<string, LengthMeasure> = { characters, tokens: tokenEstimate };

function fail(message: string): never {
  process.stderr.write(`${message}\n\n${USAGE}\n`);
  process.exit(1);
}

function wholeNumber(name: string, value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!/^\d+$/.test(value)) fail(`--${name} must be a whole number, got "${value}"`);
  return Number(value);
}

const { values, positionals } = (() => {
  try {
    return parseArgs({
      allowPositionals: true,
      options: {
        size: { type: "string" },
        overlap: { type: "string" },
        length: { type: "string" },
        page: { type: "string" },
        limit: { type: "string" },
        raw: { type: "boolean", default: false },
        "stats-only": { type: "boolean", default: false },
        help: { type: "boolean", default: false },
      },
    });
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
})();

if (values.help) {
  process.stdout.write(`${USAGE}\n`);
  process.exit(0);
}
const [file] = positionals;
if (!file || positionals.length > 1) fail("Give exactly one PDF file.");

const length = LENGTHS[values.length ?? "characters"];
if (!length) fail(`--length must be "characters" or "tokens", got "${values.length}"`);
const settings = {
  size: wholeNumber("size", values.size, DEFAULT_CHUNKING.size),
  overlap: wholeNumber("overlap", values.overlap, DEFAULT_CHUNKING.overlap),
};
try {
  validateChunkingSettings(settings);
} catch (error) {
  if (error instanceof InvalidChunkingSettingsError) fail(error.message);
  throw error;
}
const onlyPage = values.page === undefined ? undefined : wholeNumber("page", values.page, 1);
const limit = wholeNumber("limit", values.limit, Number.POSITIVE_INFINITY);

// pnpm runs scripts from apps/api; a relative path means relative to where
// the command was typed, which pnpm passes as INIT_CWD.
const pdfPath = path.resolve(process.env["INIT_CWD"] ?? process.cwd(), file);
const data = await readFile(pdfPath).catch((error: unknown) =>
  fail(`Cannot read ${pdfPath}: ${error instanceof Error ? error.message : String(error)}`),
);

const extractor = new PdfjsExtractor({ memoryLimitMb: 512 });
const pdf = await extractor
  .extract(data, { maxPages: 2000, timeoutMs: 300_000, maxTextChars: 20_000_000 })
  .catch((error: unknown) => {
    if (error instanceof PdfExtractionError)
      fail(`Cannot extract text: ${error.reason} (${error.detail})`);
    throw error;
  });

const pages = pdf.pages.map((page) => ({
  pageNumber: page.pageNumber,
  text: cleanText(page.text),
}));
const chunks = chunkPages(pages, { ...settings, length });
const unit = length.name;

// --- chunks -----------------------------------------------------------------

const color = process.stdout.isTTY;
const dim = (text: string) => (color ? styleText("dim", text) : `[${text}]`);
const bold = (text: string) => (color ? styleText("bold", text) : text);

if (values.raw && !values["stats-only"]) {
  for (const [i, page] of pdf.pages.entries()) {
    if (onlyPage !== undefined && page.pageNumber !== onlyPage) continue;
    process.stdout.write(`${bold(`=== page ${page.pageNumber}: extracted ===`)}\n${page.text}\n`);
    process.stdout.write(
      `${bold(`=== page ${page.pageNumber}: cleaned ===`)}\n${pages[i]?.text ?? ""}\n\n`,
    );
  }
}

function printChunk(chunk: Chunk): void {
  // `overlap` counts UTF-16 units from the chunk's start, like JavaScript
  // string indexes, and always falls between whole characters.
  const repeated = chunk.text.slice(0, chunk.overlap);
  const fresh = chunk.text.slice(chunk.overlap);
  process.stdout.write(
    `${bold(`--- chunk ${chunk.index} · page ${chunk.pageNumber} · ${chunk.length} ${unit}`)}` +
      ` · offsets ${chunk.start}-${chunk.end}${chunk.overlap > 0 ? ` · overlap ${[...repeated].length} chars` : ""}\n` +
      `${repeated ? dim(repeated) : ""}${fresh}\n\n`,
  );
}

if (!values["stats-only"]) {
  const shown = chunks.filter((chunk) => onlyPage === undefined || chunk.pageNumber === onlyPage);
  shown.slice(0, limit).forEach(printChunk);
  if (shown.length > limit)
    process.stdout.write(dim(`... ${shown.length - limit} more chunks`) + "\n\n");
}

// --- statistics -------------------------------------------------------------

const lengths = chunks.map((chunk) => chunk.length);
const cleanedChars = pages.reduce((sum, page) => sum + [...page.text].length, 0);
const chunkedChars = chunks.reduce((sum, chunk) => sum + [...chunk.text].length, 0);
const overlapChars = chunks.reduce(
  (sum, chunk) => sum + [...chunk.text.slice(0, chunk.overlap)].length,
  0,
);
const textLayer = inspectTextLayer(pages.map((page) => page.text));
const sorted = [...lengths].sort((a, b) => a - b);
const middle = Math.floor(sorted.length / 2);
const median =
  sorted.length === 0
    ? 0
    : sorted.length % 2
      ? (sorted[middle] ?? 0)
      : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
const percent = (part: number, whole: number) =>
  whole ? `${((100 * part) / whole).toFixed(1)}%` : "-";

const stats: [string, string][] = [
  ["file", path.basename(pdfPath)],
  ["pages", `${pdf.pageCount} (${textLayer.emptyPages} without text)`],
  ["settings", `size ${settings.size} ${unit}, overlap ${settings.overlap} ${unit}`],
  [
    "characters",
    `${pdf.pages.reduce((sum, page) => sum + [...page.text].length, 0)} extracted, ${cleanedChars} after cleaning`,
  ],
  ["chunks", String(chunks.length)],
  [
    `chunk ${unit}`,
    chunks.length
      ? `min ${sorted[0]}, median ${median}, mean ${(lengths.reduce((a, b) => a + b, 0) / chunks.length).toFixed(0)}, max ${sorted.at(-1)}`
      : "-",
  ],
  ["smaller than half size", String(lengths.filter((n) => n < settings.size / 2).length)],
  [
    "overlap",
    `${overlapChars} characters repeated (${percent(overlapChars, cleanedChars)} extra to embed and store)`,
  ],
  ["stored text", `${chunkedChars} characters for ${cleanedChars} of text`],
];
if (textLayer.looksScanned) {
  stats.push(["warning", "very little text: probably scanned, and the app would reject it"]);
}
const width = Math.max(...stats.map(([label]) => label.length));
process.stdout.write(`${bold("=== statistics ===")}\n`);
for (const [label, value] of stats) process.stdout.write(`${label.padEnd(width)}  ${value}\n`);
