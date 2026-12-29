import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { buildPdf } from "../../api/src/test/pdf-fixtures";

const PASSWORD = "correct horse battery staple";

async function register(page: Page) {
  const name = "Search Tester";
  await page.goto("/register");
  await page.getByLabel("Name").fill(name);
  await page.getByLabel("Email").fill(`search-${randomUUID()}@example.test`);
  await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page.getByRole("heading", { name: `Hello, ${name}` })).toBeVisible();
}

// Two pages on unrelated subjects. The browser tests embed with the fake
// provider, which matches shared words, so questions reuse the pages' words.
const geology = buildPdf({
  pages: [
    {
      lines: [
        "Volcanoes erupt molten lava from deep underground.",
        "The lava flows downhill and cools into dark basalt rock.",
      ],
    },
    {
      lines: [
        "Orchids bloom in warm and humid greenhouses.",
        "Saffron is harvested by hand from crocus flowers.",
      ],
    },
  ],
});

async function search(page: Page, question: string) {
  await page.getByLabel("Question").fill(question);
  await page.getByRole("button", { name: "Ask", exact: true }).click();
}

const nav = (page: Page, name: string) =>
  page.getByRole("navigation", { name: "Main" }).getByRole("link", { name, exact: true });

test("answers from documents with citations, opens a source at its page, and narrows to one document", async ({
  page,
}) => {
  await register(page);

  // Before any upload: nothing to search.
  await nav(page, "Search").click();
  await expect(page).toHaveURL(/\/search$/);
  await search(page, "lava");
  await expect(page.getByText("You have no documents to search")).toBeVisible();

  await nav(page, "Documents").click();
  await page
    .getByLabel("Choose PDF files to upload")
    .setInputFiles({ name: "nature.pdf", mimeType: "application/pdf", buffer: geology });
  const row = page.getByRole("list", { name: "Documents", exact: true }).getByRole("listitem");
  await expect(row).toContainText("Ready", { timeout: 60_000 });

  // The answer, streamed, citing the right page, which is listed as its source.
  // (The browser tests answer with the fake model: it quotes the passage
  // sharing the most words with the question, and cites it.)
  await nav(page, "Search").click();
  await search(page, "where does the lava flow from volcanoes");
  const answer = page.getByTestId("answer-text");
  await expect(answer).toHaveText("Volcanoes erupt molten lava from deep underground. [1]");
  await expect(page.getByTestId("answer-meta")).toBeVisible();
  await expect(page.getByRole("button", { name: "Ask", exact: true })).toBeVisible();
  const passages = page.getByTestId("passage");
  await expect(passages.first()).toContainText("[1] nature.pdf · page 1");
  await expect(passages.first()).toContainText("cited");
  await expect(passages.first()).toContainText(
    "The lava flows downhill and cools into dark basalt rock.",
  );
  await expect(passages.filter({ hasText: "page 2" })).toHaveCount(0);
  await answer.getByRole("link", { name: "Source 1" }).click();
  await expect(page).toHaveURL(/#source-1$/);

  // Nothing related: an honest "no match" and no answer, never the closest unrelated text.
  await search(page, "telescopes violins harbours");
  await expect(page.getByTestId("no-matches")).toBeVisible();
  await expect(page.getByTestId("no-matches")).toContainText("no answer was written");
  await expect(passages).toHaveCount(0);
  await expect(page.getByTestId("answer")).toHaveCount(0);

  // A result opens its document at that page.
  await search(page, "saffron crocus orchids");
  const best = passages.first();
  await expect(best).toContainText("page 2");
  await best.getByRole("link", { name: "nature.pdf · page 2" }).click();
  await expect(page).toHaveURL(/\/documents\/[0-9a-f-]+\?page=2$/);
  await expect(page.getByRole("heading", { name: "nature.pdf" })).toBeVisible();

  // From the document: search only it.
  await page.getByRole("link", { name: "Search this document" }).click();
  await expect(page).toHaveURL(/\/search\?document=[0-9a-f-]+$/);
  await expect(page.getByTestId("search-scope")).toHaveText("nature.pdf");
  await search(page, "lava flows downhill into basalt rock");
  await expect(passages.first()).toContainText("nature.pdf · page 1");
  await page.getByRole("link", { name: "Search all documents instead" }).click();
  await expect(page).toHaveURL(/\/search$/);
  await expect(page.getByTestId("search-scope")).toHaveCount(0);
});

test("never puts the question in a URL", async ({ page }) => {
  const urls: string[] = [];
  page.on("request", (req) => urls.push(req.url()));
  await register(page);
  await page.goto("/search");
  await search(page, "private question about lava");
  await expect(page.getByText("You have no documents to search")).toBeVisible();
  expect(urls.some((url) => url.includes("private"))).toBe(false);
});
