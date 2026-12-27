// Learning tool: semantic search over one PDF, entirely in memory. It runs
// the Phase 5 extraction, cleaning and chunking, embeds every chunk and the
// question with the configured provider, and prints the closest chunks.
// No database or server needed; the provider settings come from the root .env.
//
//   pnpm embed:search <file.pdf> "your question" [--top 5] [--size 1000] [--overlap 150]
import { readFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import {
  characters,
  chunkPages,
  cleanText,
  cosineSimilarity,
  DEFAULT_CHUNKING,
  InvalidChunkingSettingsError,
  validateChunkingSettings,
} from "@pdf-chat/ai-core";
import { chunkSizeWarning } from "../integrations/embeddings/config";
import { PdfExtractionError } from "../extraction/pdf-extractor";
import { PdfjsExtractor } from "../extraction/pdfjs-extractor";
import {
  bold,
  describeCall,
  dim,
  fail,
  orFail,
  providerFromEnv,
  score,
  warnAboutDataLeaving,
} from "./embedding-tool";

const USAGE = `Usage: pnpm embed:search <file.pdf> "question" [options]

Options:
  --top N          how many chunks to show (default 5)
  --size N         chunk size in characters (default: CHUNK_SIZE from .env, else ${DEFAULT_CHUNKING.size})
  --overlap N      chunk overlap in characters (default: CHUNK_OVERLAP, else ${DEFAULT_CHUNKING.overlap})
  --max-chunks N   refuse a PDF with more chunks than this (default 300), to limit cost
  --verbose        also log each request
  --help           show this help

Every chunk of the PDF and the question are sent to the provider configured in
.env (EMBEDDING_PROVIDER).`;

const { values, positionals } = (() => {
  try {
    return parseArgs({
      allowPositionals: true,
      options: {
        top: { type: "string" },
        size: { type: "string" },
        overlap: { type: "string" },
        "max-chunks": { type: "string" },
        verbose: { type: "boolean", default: false },
        help: { type: "boolean", default: false },
      },
    });
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error), USAGE);
  }
})();
if (values.help) {
  process.stdout.write(`${USAGE}\n`);
  process.exit(0);
}

function wholeNumber(name: string, value: string | undefined, fallback: number): number {
  if (value === undefined || value === "") return fallback;
  if (!/^\d+$/.test(value)) fail(`${name} must be a whole number`, USAGE);
  return Number(value);
}

const [file, ...words] = positionals;
const question = words.join(" ").trim();
if (!file || !question) fail("Give a PDF file and a question.", USAGE);

const top = wholeNumber("--top", values.top, 5);
const maxChunks = wholeNumber("--max-chunks", values["max-chunks"], 300);
const settings = {
  size: wholeNumber("--size", values.size ?? process.env["CHUNK_SIZE"], DEFAULT_CHUNKING.size),
  overlap: wholeNumber(
    "--overlap",
    values.overlap ?? process.env["CHUNK_OVERLAP"],
    DEFAULT_CHUNKING.overlap,
  ),
};
try {
  validateChunkingSettings(settings);
} catch (error) {
  if (error instanceof InvalidChunkingSettingsError) fail(error.message, USAGE);
  throw error;
}

// Configuration problems surface before the PDF is read.
const { provider, config } = providerFromEnv({ verbose: values.verbose });
const sizeWarning = chunkSizeWarning(config, settings.size);
if (sizeWarning) process.stderr.write(`warning: ${sizeWarning}\n\n`);

// --- Phase 5: extract, clean, chunk ------------------------------------------
const pdfPath = path.resolve(process.env["INIT_CWD"] ?? process.cwd(), file);
const data = await readFile(pdfPath).catch((error: unknown) =>
  fail(`Cannot read ${pdfPath}: ${error instanceof Error ? error.message : String(error)}`),
);
const pdf = await new PdfjsExtractor({ memoryLimitMb: 512 })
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
const chunks = chunkPages(pages, { ...settings, length: characters });
if (chunks.length === 0) fail("The PDF has no text to search (is it scanned?).");
if (chunks.length > maxChunks) {
  fail(
    `The PDF makes ${chunks.length} chunks, more than --max-chunks ${maxChunks}. Raise it to embed them all.`,
  );
}

process.stdout.write(
  `${bold(path.basename(pdfPath))}: ${pdf.pageCount} pages, ${chunks.length} chunks ` +
    `(size ${settings.size}, overlap ${settings.overlap} characters)\n`,
);
warnAboutDataLeaving(config, `All ${chunks.length} chunks of this PDF and your question`);

// --- embed -------------------------------------------------------------------
let started = performance.now();
const documents = await orFail(provider.embedDocuments(chunks.map((chunk) => chunk.text)));
const documentsMs = performance.now() - started;
started = performance.now();
const query = await orFail(provider.embedQuery(question));
const queryMs = performance.now() - started;

process.stdout.write(
  `${bold(`${config.provider} · ${config.model} · ${config.dimensions} dimensions`)}\n` +
    `${dim(`chunks:   ${describeCall(documents, documentsMs)}`)}\n` +
    `${dim(`question: ${describeCall(query, queryMs)}`)}\n\n`,
);

// --- rank by cosine similarity -----------------------------------------------
const ranked = chunks
  .map((chunk, i) => ({
    chunk,
    score: cosineSimilarity(query.vector, documents.vectors[i] as number[]),
  }))
  .sort((a, b) => b.score - a.score);

process.stdout.write(`${bold("Question:")} ${question}\n\n`);
for (const [i, { chunk, score: value }] of ranked.slice(0, top).entries()) {
  const preview = chunk.text.length > 500 ? `${chunk.text.slice(0, 500)}…` : chunk.text;
  process.stdout.write(
    `${bold(`#${i + 1}  ${score(value).trim()}  page ${chunk.pageNumber} · chunk ${chunk.index}`)}\n${preview}\n\n`,
  );
}

const scores = ranked.map((r) => r.score);
const median = scores[Math.floor(scores.length / 2)] as number;
process.stdout.write(
  `${bold("Scores")} best ${score(scores[0] as number).trim()}, median ${score(median).trim()}, ` +
    `worst ${score(scores.at(-1) as number).trim()} over ${scores.length} chunks\n` +
    dim(
      "A clear gap between the best chunks and the median means the question matches a few passages\n" +
        "well; similar scores everywhere mean nothing stands out (or the answer is not in the PDF).",
    ) +
    "\n",
);
