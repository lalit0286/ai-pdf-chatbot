const BASE = "http://internal.invalid";
const DEFAULT_PATH = "/dashboard";
const AUTH_PAGES = new Set(["/login", "/register"]);

function hasControlCharacter(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/**
 * The page to go to after signing in. Only paths inside this app are allowed,
 * so a crafted link like /login?next=https://evil.example cannot turn the
 * login page into a redirect to another site (an "open redirect").
 */
export function safeReturnPath(value: string | null | undefined): string {
  if (!value?.startsWith("/")) return DEFAULT_PATH;
  // "//host" and "/\host" are protocol-relative URLs to another site in browsers.
  if (value.startsWith("//") || value.includes("\\")) return DEFAULT_PATH;
  // Control characters can be stripped by browsers, turning "/\t/host" into "//host".
  if (hasControlCharacter(value)) return DEFAULT_PATH;
  if (!URL.canParse(value, BASE)) return DEFAULT_PATH;

  const url = new URL(value, BASE);
  if (url.origin !== BASE) return DEFAULT_PATH;
  // Returning to the login page after logging in would be a loop.
  if (AUTH_PAGES.has(url.pathname)) return DEFAULT_PATH;
  return `${url.pathname}${url.search}${url.hash}`;
}

/** The login page URL that returns to `path` afterwards. */
export function loginPathFor(path: string): string {
  const target = safeReturnPath(path);
  return target === DEFAULT_PATH ? "/login" : `/login?next=${encodeURIComponent(target)}`;
}
