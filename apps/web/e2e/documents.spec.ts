import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { expect, test, type Page } from "@playwright/test";
import { buildPdf, makePdf, makeTextPdf } from "../../api/src/test/pdf-fixtures";
import { DatabaseSync } from "node:sqlite";
import {
  ACCESS_TOKEN_REJECTED_AFTER_MS,
  API_URL,
  E2E_UPLOAD_MAX_BYTES,
  E2E_VECTOR_STORE_PATH,
} from "../playwright.config";

const PASSWORD = "correct horse battery staple";

async function register(page: Page) {
  const name = "Docs Tester";
  await page.goto("/register");
  await page.getByLabel("Name").fill(name);
  await page.getByLabel("Email").fill(`docs-${randomUUID()}@example.test`);
  await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page.getByRole("heading", { name: `Hello, ${name}` })).toBeVisible();
}

// Enough words to count as a real text layer (a few letters would be
// rejected as a scanned PDF).
const pdfFile = (name: string, text = name) => ({
  name,
  mimeType: "application/pdf",
  buffer: makePdf({ text: `${text}: a short test document with a few plain words.` }),
});

const chooseFiles = (page: Page, files: Parameters<Page["setInputFiles"]>[1]) =>
  page.getByLabel("Choose PDF files to upload").setInputFiles(files);

const uploadRow = (page: Page, name: string) =>
  page.getByRole("list", { name: "Uploads" }).getByRole("listitem", { name, exact: true });

const documentList = (page: Page) => page.getByRole("list", { name: "Documents", exact: true });

/** Every URL the page requests, to check that no token ends up in one. */
function recordUrls(page: Page): string[] {
  const urls: string[] = [];
  page.on("request", (req) => urls.push(req.url()));
  return urls;
}

test("uploads several files, flags the bad ones, pages, searches, previews, downloads and deletes", async ({
  page,
}) => {
  const urls = recordUrls(page);
  await register(page);
  await page.getByRole("link", { name: "Documents" }).click();
  await expect(page).toHaveURL(/\/documents$/);
  await expect(page.getByText("No documents yet")).toBeVisible();

  const good = Array.from({ length: 11 }, (_, i) =>
    pdfFile(`file ${String(i + 1).padStart(2, "0")}.pdf`),
  );
  await chooseFiles(page, [
    ...good,
    { name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("not a pdf") },
    { name: "fake.pdf", mimeType: "application/pdf", buffer: Buffer.from("not a pdf at all") },
    {
      name: "huge.pdf",
      mimeType: "application/pdf",
      buffer: makePdf({ size: E2E_UPLOAD_MAX_BYTES + 1 }),
    },
  ]);

  // Caught in the browser, never sent.
  await expect(uploadRow(page, "notes.txt")).toContainText("Not a PDF");
  await expect(uploadRow(page, "huge.pdf")).toContainText("Larger than the 1 MB limit");
  // Sent, and refused by the API's signature check.
  await expect(uploadRow(page, "fake.pdf")).toContainText("The file is not a PDF.");
  for (const { name } of good) await expect(uploadRow(page, name)).toContainText("Uploaded");
  await expect(uploadRow(page, "fake.pdf").getByRole("button", { name: "Retry" })).toHaveCount(0);

  // Ten a page, newest first, labelled honestly.
  const list = documentList(page);
  await expect(list.getByRole("listitem")).toHaveCount(10);
  await expect(page.getByText("11 documents · Page 1 of 2")).toBeVisible();
  // Real statuses, followed by polling: extracted, embedded, then Ready.
  await expect(list.getByText("Ready", { exact: true })).toHaveCount(10, { timeout: 60_000 });
  await page.getByRole("button", { name: "Next" }).click();
  await expect(page).toHaveURL(/[?&]page=2/);
  await expect(list.getByRole("listitem")).toHaveCount(1);

  // Search lives in the URL and survives a reload.
  await page.getByLabel("Search documents by filename").fill("file 07");
  await expect(page).toHaveURL(/[?&]q=file\+07/);
  await expect(page).not.toHaveURL(/page=/);
  await expect(list.getByRole("listitem")).toHaveCount(1);
  await page.reload();
  await expect(page.getByLabel("Search documents by filename")).toHaveValue("file 07");
  await expect(list.getByRole("listitem")).toHaveCount(1);

  await page.getByLabel("Search documents by filename").fill("no such file");
  await expect(page.getByText("No documents match")).toBeVisible();
  await page.getByRole("button", { name: "Clear filters" }).click();
  await expect(list.getByRole("listitem")).toHaveCount(10);

  // Details, preview and download. Found by search: which file is oldest, and
  // so on page 2, depends on which of the parallel uploads finished first.
  await page.getByLabel("Search documents by filename").fill("file 03");
  await expect(list.getByRole("listitem")).toHaveCount(1);
  await list.getByRole("link", { name: /file 03\.pdf/ }).click();
  await expect(page.getByRole("heading", { name: "file 03.pdf" })).toBeVisible();
  const frame = page.getByTitle("Preview of file 03.pdf");
  await expect(frame).toHaveAttribute("src", /^blob:/);

  const downloading = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download" }).click();
  const download = await downloading;
  expect(download.suggestedFilename()).toBe("file 03.pdf");
  const saved = await readFile(await download.path());
  expect(saved.equals(good[2]?.buffer ?? Buffer.alloc(0))).toBe(true);

  // Delete, after confirming.
  await page.getByRole("button", { name: "Delete" }).click();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toContainText("file 03.pdf");
  await dialog.getByRole("button", { name: "Delete" }).click();
  await expect(page.getByText("Deleted “file 03.pdf”")).toBeVisible();
  await expect(page).toHaveURL(/\/documents$/);
  await expect(page.getByText("10 documents · Page 1 of 1")).toBeVisible();

  // The access token never travelled in a URL.
  expect(urls.filter((url) => url.includes("eyJ"))).toEqual([]);
});

test("cancels an upload in flight, then retries it", async ({ page }) => {
  await register(page);
  await page.goto("/documents");
  await expect(page.getByText("No documents yet")).toBeVisible();

  // Hold the first upload in the browser, unsent, so there is time to cancel
  // it. It is never continued, so it cannot reach the API. (That the API
  // keeps nothing from an upload aborted mid-stream is tested in the API
  // suite, with a real socket: the browser cannot slow its own upload.)
  let hold = true;
  await page.route(`${API_URL}/api/documents`, (route) => {
    if (route.request().method() === "POST" && hold) return; // left pending
    return route.fallback();
  });

  await chooseFiles(page, [pdfFile("slow.pdf")]);
  const row = uploadRow(page, "slow.pdf");
  await expect(row).toContainText("Uploading");
  await row.getByRole("button", { name: "Cancel" }).click();
  await expect(row).toContainText("Cancelled");
  await expect(page.getByText("No documents yet")).toBeVisible();

  hold = false;
  await row.getByRole("button", { name: "Retry" }).click();
  await expect(row).toContainText("Uploaded");
  await expect(documentList(page).getByRole("listitem")).toHaveCount(1);
  await page.reload();
  await expect(documentList(page).getByRole("listitem")).toHaveCount(1);
});

test("retries an upload that failed, from its row", async ({ page }) => {
  await register(page);
  await page.goto("/documents");
  // The first attempt fails at the network level; the retry goes through.
  let failures = 1;
  await page.route(`${API_URL}/api/documents`, (route) => {
    if (route.request().method() === "POST" && failures-- > 0) return route.abort("failed");
    return route.fallback();
  });
  await chooseFiles(page, [pdfFile("flaky.pdf")]);
  const row = uploadRow(page, "flaky.pdf");
  await expect(row).toContainText("The upload failed");
  await row.getByRole("button", { name: "Retry" }).click();
  await expect(row).toContainText("Uploaded");
  await expect(documentList(page).getByRole("listitem")).toHaveCount(1);
});

test("uploads after the access token has expired, refreshing once", async ({ page }) => {
  await register(page);
  await page.goto("/documents");
  await expect(page.getByText("No documents yet")).toBeVisible();

  const seen: string[] = [];
  page.on("response", (res) => {
    const { pathname } = new URL(res.url());
    const method = res.request().method();
    if (
      method !== "OPTIONS" &&
      (pathname === "/api/documents" || pathname === "/api/auth/refresh")
    ) {
      seen.push(`${method} ${pathname} ${res.status()}`);
    }
  });
  await page.waitForTimeout(ACCESS_TOKEN_REJECTED_AFTER_MS);

  await chooseFiles(page, [pdfFile("after-expiry.pdf")]);
  await expect(uploadRow(page, "after-expiry.pdf")).toContainText("Uploaded");
  await expect(documentList(page).getByRole("listitem")).toHaveCount(1);
  expect(seen.slice(0, 3)).toEqual([
    "POST /api/documents 401",
    "POST /api/auth/refresh 200",
    "POST /api/documents 201",
  ]);
});

test("the dashboard shows real counts and recent documents", async ({ page }) => {
  await register(page);
  await expect(page.getByTestId("document-count")).toHaveText("0");
  await page.getByRole("link", { name: "Upload PDFs" }).click();
  await expect(page).toHaveURL(/\/documents$/);
  await chooseFiles(page, [pdfFile("quarterly.pdf")]);
  await expect(uploadRow(page, "quarterly.pdf")).toContainText("Uploaded");

  await page.getByRole("link", { name: "Dashboard" }).click();
  await expect(page.getByTestId("document-count")).toHaveText("1");
  await expect(page.getByRole("link", { name: /quarterly\.pdf/ })).toBeVisible();
});

test("the navigation works on a phone-sized screen", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await register(page);
  await page.getByRole("button", { name: "Open menu" }).click();
  await page.getByRole("dialog").getByRole("link", { name: "Documents" }).click();
  await expect(page).toHaveURL(/\/documents$/);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Documents" })).toBeVisible();
});

test("processes an upload in the background, shows its chunks, and retries a failure", async ({
  page,
}) => {
  await register(page);
  await page.getByRole("link", { name: "Documents" }).click();
  await chooseFiles(page, [
    { name: "guide.pdf", mimeType: "application/pdf", buffer: makeTextPdf(2) },
    {
      name: "locked.pdf",
      mimeType: "application/pdf",
      buffer: buildPdf({ pages: [{ lines: ["secret"] }], passwordProtected: true }),
    },
  ]);
  await expect(uploadRow(page, "guide.pdf")).toContainText("Uploaded");
  await expect(uploadRow(page, "locked.pdf")).toContainText("Uploaded");

  // The list follows the statuses by itself while something is processing.
  const list = documentList(page);
  const guideRow = list.getByRole("listitem").filter({ hasText: "guide.pdf" });
  const lockedRow = list.getByRole("listitem").filter({ hasText: "locked.pdf" });
  await expect(guideRow).toContainText("Ready", { timeout: 30_000 });
  await expect(lockedRow).toContainText("Failed", { timeout: 30_000 });
  await expect(lockedRow.getByTestId("processing-error")).toHaveText(
    "This PDF is password-protected. Remove the password, then upload it again.",
  );

  // Details: page count and the chunks, overlap highlighted.
  await guideRow.getByRole("link").click();
  await expect(page.getByRole("heading", { name: "guide.pdf" })).toBeVisible();
  await expect(page.getByTestId("page-count")).toHaveText("2");
  const chunks = page.getByRole("list", { name: "Chunks" }).getByRole("listitem");
  await expect(chunks.first()).toContainText("Page 1 paragraph 1 explains one idea");
  await expect(chunks.last()).toContainText("Page 2");
  expect(await chunks.count()).toBeGreaterThan(2);
  await expect(page.getByTestId("overlap-text").first()).toBeVisible();
  await expect(page.getByText(/up to 200 characters, 40 overlap/)).toBeVisible();

  // A failure shows its reason; Retry queues it again, and it fails again
  // for the same reason (the file still has a password).
  await page.getByRole("link", { name: "Documents", exact: true }).first().click();
  await lockedRow.getByRole("link").click();
  await expect(page.getByTestId("processing-error")).toContainText("password-protected");
  await page.getByRole("button", { name: "Retry" }).dblclick();
  await expect(page.getByText("“locked.pdf” is queued again").first()).toBeVisible();
  await expect(page.getByRole("alert").filter({ hasText: "Processing failed" })).toBeVisible({
    timeout: 30_000,
  });
});

/** Vectors the worker stored for a document, read straight from the SQLite store. */
function storedVectors(documentId: string): number {
  const db = new DatabaseSync(E2E_VECTOR_STORE_PATH, { readOnly: true });
  try {
    const row = db
      .prepare("SELECT count(*) AS n FROM vectors WHERE document_id = ?")
      .get(documentId) as { n: number };
    return row.n;
  } finally {
    db.close();
  }
}

test("uploads a PDF, watches it become Ready, then deletes it and its vectors", async ({
  page,
}) => {
  await register(page);
  await page.getByRole("link", { name: "Documents" }).click();
  await chooseFiles(page, [
    { name: "handbook.pdf", mimeType: "application/pdf", buffer: makeTextPdf(3) },
  ]);
  await expect(uploadRow(page, "handbook.pdf")).toContainText("Uploaded");

  // The list follows it to Ready by itself.
  const row = documentList(page).getByRole("listitem").filter({ hasText: "handbook.pdf" });
  await expect(row.locator("[data-status]")).toHaveAttribute("data-status", "READY", {
    timeout: 30_000,
  });
  await expect(row).toContainText("Ready");
  await expect(row.getByTestId("needs-reindex")).toHaveCount(0);

  // Details: Ready, embedded, chunks still shown.
  await row.getByRole("link").click();
  await expect(page.getByRole("heading", { name: "handbook.pdf" })).toBeVisible();
  const documentId = new URL(page.url()).pathname.split("/").at(-1) ?? "";
  await expect(page.getByText(/Every passage has been embedded and stored/)).toBeVisible();
  const chunks = page.getByRole("list", { name: "Chunks" }).getByRole("listitem");
  await expect(chunks.first()).toBeVisible();
  // One vector per chunk, in the store the worker wrote.
  const total = Number(
    (
      await page
        .getByText(/\d+ chunks?/)
        .first()
        .textContent()
    )?.match(/(\d+) chunk/)?.[1] ?? 0,
  );
  expect(storedVectors(documentId)).toBeGreaterThan(0);
  if (total > 0) expect(storedVectors(documentId)).toBe(total);

  // The dashboard shows it as Ready too.
  await page.getByRole("link", { name: "Dashboard" }).click();
  await expect(
    page.getByRole("link", { name: /handbook\.pdf/ }).locator("[data-status]"),
  ).toHaveAttribute("data-status", "READY");

  // Delete: gone for the user at once, and the worker removes the vectors.
  await page.getByRole("link", { name: /handbook\.pdf/ }).click();
  await page.getByRole("button", { name: "Delete" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete" }).click();
  await expect(page.getByText("Deleted “handbook.pdf”")).toBeVisible();
  await expect(page.getByText("No documents yet")).toBeVisible();
  await expect.poll(() => storedVectors(documentId), { timeout: 30_000 }).toBe(0);
});
