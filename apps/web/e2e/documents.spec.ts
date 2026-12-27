import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { expect, test, type Page } from "@playwright/test";
import { makePdf } from "../../api/src/test/pdf-fixtures";
import {
  ACCESS_TOKEN_REJECTED_AFTER_MS,
  API_URL,
  E2E_UPLOAD_MAX_BYTES,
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

const pdfFile = (name: string, text = name) => ({
  name,
  mimeType: "application/pdf",
  buffer: makePdf({ text }),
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
  await expect(list.getByText("Uploaded").first()).toBeVisible();
  await expect(page.getByText("Processing", { exact: true })).toHaveCount(0);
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

  // Details, preview and download.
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
