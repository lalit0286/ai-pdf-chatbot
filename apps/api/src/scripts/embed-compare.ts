// Learning tool: embeds a few sentences with the configured provider and
// prints how similar each pair is. No database or server needed; the
// provider settings come from the root .env.
//
//   pnpm embed:compare                    the built-in sentences
//   pnpm embed:compare --file mine.txt    one sentence per line (# comments)
//   pnpm embed:compare --verbose          also log each request
import { readFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { cosineSimilarity } from "@pdf-chat/ai-core";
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

const USAGE = `Usage: pnpm embed:compare [--file sentences.txt] [--verbose]

Embeds sentences and prints their cosine similarities. The text is sent to
the provider configured in .env (EMBEDDING_PROVIDER).`;

interface Sentence {
  label: string;
  text: string;
}

/** Built in: pairs chosen to show what embeddings capture and what they miss. */
const BUILT_IN: Sentence[] = [
  { label: "cat", text: "The cat sat on the mat." },
  { label: "kitten", text: "A kitten was resting on the rug." },
  { label: "password", text: "How do I reset my password?" },
  { label: "login", text: "I forgot my login details and need to change them." },
  { label: "stocks", text: "The stock market fell sharply today." },
  { label: "good film", text: "This movie was wonderful." },
  { label: "bad film", text: "This movie was terrible." },
  { label: "boil (en)", text: "Water boils at 100 degrees Celsius at sea level." },
  { label: "boil (hi)", text: "समुद्र तल पर पानी 100 डिग्री सेल्सियस पर उबलता है।" },
];

const PAIRS: [string, string, string][] = [
  ["cat", "kitten", "paraphrase: different words, same scene"],
  ["password", "login", "paraphrase: same request"],
  ["boil (en)", "boil (hi)", "translation: English and Hindi"],
  ["good film", "bad film", "opposite meanings, nearly the same words"],
  ["cat", "stocks", "unrelated"],
  ["password", "boil (en)", "unrelated"],
];

const { values } = (() => {
  try {
    return parseArgs({
      options: {
        file: { type: "string" },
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

let sentences = BUILT_IN;
if (values.file) {
  const file = path.resolve(process.env["INIT_CWD"] ?? process.cwd(), values.file);
  const text = await readFile(file, "utf8").catch((error: unknown) =>
    fail(`Cannot read ${file}: ${error instanceof Error ? error.message : String(error)}`),
  );
  sentences = text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"))
    .map((line, i) => ({ label: `S${i + 1}`, text: line }));
  if (sentences.length < 2) fail("The file needs at least two sentences.", USAGE);
}

const { provider, config } = providerFromEnv({ verbose: values.verbose });
warnAboutDataLeaving(config, `${sentences.length} sentences`);

const started = performance.now();
const result = await orFail(provider.embedDocuments(sentences.map((s) => s.text)));
const ms = performance.now() - started;
const vectors = result.vectors;

process.stdout.write(
  `${bold(`${config.provider} · ${config.model} · ${config.dimensions} dimensions`)}\n` +
    `${dim(describeCall(result, ms))}\n\n`,
);

// --- sentences ---------------------------------------------------------------
const ids = sentences.map((_, i) => `S${i + 1}`);
sentences.forEach((s, i) => {
  const label = values.file ? "" : ` ${dim(`(${s.label})`)}`;
  process.stdout.write(`${bold(ids[i] as string)}${label}  ${s.text}\n`);
});

// --- matrix ------------------------------------------------------------------
const cell = 7;
process.stdout.write(
  `\n${bold("Cosine similarity")} ${dim("(1 = same direction, 0 = unrelated)")}\n`,
);
process.stdout.write(`${"".padStart(4)}${ids.map((id) => id.padStart(cell)).join("")}\n`);
const sim = (i: number, j: number) =>
  cosineSimilarity(vectors[i] as number[], vectors[j] as number[]);
for (let i = 0; i < sentences.length; i++) {
  const row = ids.map((_, j) =>
    j === i ? dim("    -  ".padStart(cell)) : score(sim(i, j)).padStart(cell),
  );
  process.stdout.write(`${(ids[i] as string).padEnd(4)}${row.join("")}\n`);
}

// --- pairs, ranked -----------------------------------------------------------
const all: number[] = [];
for (let i = 0; i < sentences.length; i++)
  for (let j = i + 1; j < sentences.length; j++) all.push(sim(i, j));
all.sort((a, b) => b - a);

if (!values.file) {
  process.stdout.write(
    `\n${bold("Pairs worth comparing")} ${dim(`(rank among all ${all.length} pairs)`)}\n`,
  );
  const index = (label: string) => BUILT_IN.findIndex((s) => s.label === label);
  for (const [a, b, why] of PAIRS) {
    const value = sim(index(a), index(b));
    const rank = all.findIndex((x) => x <= value) + 1;
    process.stdout.write(
      `${score(value)}  #${String(rank).padEnd(3)} ${`${a} / ${b}`.padEnd(22)} ${dim(why)}\n`,
    );
  }
}
process.stdout.write(
  `\n${dim(
    "Read the scores relative to each other, not against a fixed threshold: every model has its\n" +
      "own range (some put unrelated text at 0.1, others at 0.5).",
  )}\n`,
);
