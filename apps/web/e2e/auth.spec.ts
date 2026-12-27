import { randomUUID } from "node:crypto";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { ACCESS_TOKEN_REJECTED_AFTER_MS, API_URL, WEB_URL } from "../playwright.config";

const PASSWORD = "correct horse battery staple";

function newAccount() {
  return { name: "Ann Lee", email: `ann-${randomUUID()}@example.test`, password: PASSWORD };
}

/** Creates an account straight through the API, as the web app would. */
async function createAccount(request: APIRequestContext) {
  const account = newAccount();
  const res = await request.post(`${API_URL}/api/auth/register`, {
    data: account,
    headers: { Origin: WEB_URL },
  });
  expect(res.status()).toBe(201);
  return account;
}

async function registerThroughUi(page: Page) {
  const account = newAccount();
  await page.goto("/register");
  await page.getByLabel("Name").fill(account.name);
  await page.getByLabel("Email").fill(account.email);
  await page.getByLabel("Password", { exact: true }).fill(account.password);
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page).toHaveURL(/\/dashboard$/);
  await expect(page.getByRole("heading", { name: `Hello, ${account.name}` })).toBeVisible();
  return account;
}

async function signIn(page: Page, email: string) {
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
}

/** Statuses of the auth API responses this page receives, in order. */
function recordAuthResponses(page: Page): string[] {
  const seen: string[] = [];
  page.on("response", (res) => {
    const { pathname } = new URL(res.url());
    if (pathname.startsWith("/api/auth/")) seen.push(`${pathname} ${res.status()}`);
  });
  return seen;
}

/** Makes TanStack Query treat the tab as refocused, refetching stale queries. */
const refocus = (page: Page) =>
  page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));

const dashboardHeading = (page: Page) => page.getByRole("heading", { name: /^Hello, / });

test("registers, stays signed in after a reload, and keeps tokens out of web storage", async ({
  page,
  context,
}) => {
  await registerThroughUi(page);

  await page.reload();
  await expect(page).toHaveURL(/\/dashboard$/);
  await expect(dashboardHeading(page)).toBeVisible();

  const stored = await page.evaluate(() => ({
    storage: JSON.stringify({ ...localStorage, ...sessionStorage }),
    cookies: document.cookie,
  }));
  expect(stored.storage).not.toContain("eyJ"); // no JWT in localStorage or sessionStorage
  expect(stored.cookies).not.toContain("pdf_chat_refresh"); // HttpOnly: invisible to scripts

  // The cookie is scoped to /api/auth, so ask for a URL under that path.
  const cookies = await context.cookies(`${API_URL}/api/auth/refresh`);
  const refresh = cookies.find((c) => c.name === "pdf_chat_refresh");
  expect(refresh).toMatchObject({ httpOnly: true, sameSite: "Strict", path: "/api/auth" });
});

test("shows inline errors and keeps the user on the form", async ({ page, request }) => {
  const { email } = await createAccount(request);

  await page.goto("/register");
  await page.getByRole("button", { name: "Create account" }).click();
  const name = page.getByLabel("Name");
  await expect(name).toHaveAttribute("aria-invalid", "true");
  await expect(name).toBeFocused();
  await expect(page.getByText("Enter your name.")).toBeVisible();

  await name.fill("Ann");
  await page.getByLabel("Email").fill(email.toUpperCase());
  await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page.getByText("An account with this email already exists")).toBeVisible();
  await expect(page.getByLabel("Email")).toBeFocused();

  await page.goto("/login");
  await signIn(page, "nobody@example.test");
  // Scoped to the form: Next.js's route announcer is also role="alert".
  await expect(page.locator("form").getByRole("alert")).toHaveText(
    "The email or password is incorrect.",
  );
  await expect(page).toHaveURL(/\/login$/);
});

test("sends a signed-out visitor to login and back to the page they wanted", async ({
  page,
  request,
}) => {
  const { email } = await createAccount(request);

  // The server-rendered page holds only the session placeholder.
  const html = await (await request.get(`${WEB_URL}/dashboard`)).text();
  expect(html).not.toContain("Hello,");
  expect(html).toContain("Checking your session");

  await page.goto("/dashboard?tab=recent");
  await expect(page).toHaveURL(/\/login\?next=%2Fdashboard%3Ftab%3Drecent$/);
  await expect(dashboardHeading(page)).toHaveCount(0);

  await signIn(page, email);
  await expect(page).toHaveURL(/\/dashboard\?tab=recent$/);
  await expect(dashboardHeading(page)).toBeVisible();

  // Signed-in users skip the login and registration pages.
  await page.goto("/login");
  await expect(page).toHaveURL(/\/dashboard$/);
  await page.goto("/register");
  await expect(page).toHaveURL(/\/dashboard$/);
});

test("never redirects to another site after login", async ({ page, request }) => {
  const { email } = await createAccount(request);
  await page.goto("/login?next=https://evil.example/steal");
  await signIn(page, email);
  await expect(page).toHaveURL(`${WEB_URL}/dashboard`);
});

test("logout signs out every open tab and ends the session", async ({ context }) => {
  const first = await context.newPage();
  await registerThroughUi(first);
  const second = await context.newPage();
  await second.goto("/dashboard");
  await expect(dashboardHeading(second)).toBeVisible();

  await first.getByRole("button", { name: "Sign out" }).click();
  await expect(first).toHaveURL(/\/login$/);
  await expect(second).toHaveURL(/\/login$/);

  // The refresh token is revoked: a reload cannot restore the session.
  // (/dashboard is the default destination, so no ?next= is added.)
  await second.goto("/dashboard");
  await expect(second).toHaveURL(/\/login$/);
  await expect(dashboardHeading(second)).toHaveCount(0);
});

test("recovers silently when the access token expires", async ({ page }) => {
  await registerThroughUi(page);
  const responses = recordAuthResponses(page);

  await page.waitForTimeout(ACCESS_TOKEN_REJECTED_AFTER_MS);
  await refocus(page);

  await expect
    .poll(() => responses)
    .toEqual(["/api/auth/me 401", "/api/auth/refresh 200", "/api/auth/me 200"]);
  await expect(page).toHaveURL(/\/dashboard$/);
  await expect(dashboardHeading(page)).toBeVisible();
});

test("two tabs refreshing at the same moment both stay signed in", async ({ context }) => {
  const first = await context.newPage();
  await registerThroughUi(first);
  const second = await context.newPage();
  await second.goto("/dashboard");
  await expect(dashboardHeading(second)).toBeVisible();

  const firstSeen = recordAuthResponses(first);
  const secondSeen = recordAuthResponses(second);

  // Both tabs restore their session through /refresh at once...
  await Promise.all([first.reload(), second.reload()]);
  await expect(dashboardHeading(first)).toBeVisible();
  await expect(dashboardHeading(second)).toBeVisible();

  // ...and both recover from an expired access token at once.
  await first.waitForTimeout(ACCESS_TOKEN_REJECTED_AFTER_MS);
  await Promise.all([refocus(first), refocus(second)]);

  // Each tab: restored on reload, then 401, one refresh, and the retry. Every
  // refresh succeeded, so neither tab's refresh was mistaken for token reuse.
  const expected = [
    "/api/auth/refresh 200",
    "/api/auth/me 200",
    "/api/auth/me 401",
    "/api/auth/refresh 200",
    "/api/auth/me 200",
  ];
  await expect.poll(() => firstSeen, { timeout: 10_000 }).toEqual(expected);
  await expect.poll(() => secondSeen, { timeout: 10_000 }).toEqual(expected);

  // No reuse was detected: the session still works after all that.
  await first.reload();
  await expect(dashboardHeading(first)).toBeVisible();
});
