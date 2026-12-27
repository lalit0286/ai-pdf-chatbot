import { createHash, randomUUID } from "node:crypto";
import { argon2id, hash } from "argon2";
import { createDatabaseClient } from "@pdf-chat/database";
import {
  holdRefreshTokenLock,
  resetDatabase,
  resolveTestDatabaseUrl,
  waitForLockWaiters,
} from "@pdf-chat/database/testing";
import {
  apiErrorResponseSchema,
  authSessionResponseSchema,
  meResponseSchema,
  type AuthSessionResponse,
} from "@pdf-chat/shared";
import type { Express } from "express";
import { SignJWT } from "jose";
import { pino } from "pino";
import request, { type Response } from "supertest";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { loadEnv } from "../../config/env";
import { BASE_TEST_ENV } from "../../test/test-env";
import { createTestStorage } from "../../test/test-storage";
import { unusedQueue } from "../../test/test-queue";

const testStorage = await createTestStorage();
const { storage } = testStorage;
afterAll(() => testStorage.remove());

const ORIGIN = "http://localhost:3000";
const COOKIE = "pdf_chat_refresh";
const PASSWORD = "correct horse battery staple";

const databaseUrl = resolveTestDatabaseUrl(process.env);
const db = createDatabaseClient(databaseUrl);
afterAll(() => db.$disconnect());

/** Every log line the app writes, at the most verbose level. */
let logs: string[] = [];
let app: Express;

function buildApp(overrides: Record<string, string> = {}): Express {
  const env = loadEnv({
    ...BASE_TEST_ENV,
    DATABASE_URL: databaseUrl,
    CORS_ORIGINS: ORIGIN,
    // One trusted proxy, so tests can choose the client IP with X-Forwarded-For.
    TRUST_PROXY_HOPS: "1",
    RATE_LIMIT_MAX: "10000",
    ...overrides,
  });
  const logger = pino({ level: "trace" }, { write: (line: string) => void logs.push(line) });
  return createApp({ env, logger, db, storage, queue: unusedQueue });
}

beforeEach(async () => {
  await resetDatabase(db);
  logs = [];
  app = buildApp();
});

// --- helpers ---------------------------------------------------------------

const post = (target: Express, path: string) =>
  request(target).post(`/api/auth${path}`).set("Origin", ORIGIN);

function register(target = app, overrides: Record<string, string> = {}) {
  return post(target, "/register").send({
    name: "Ann Lee",
    email: "ann@example.com",
    password: PASSWORD,
    ...overrides,
  });
}

function login(email = "ann@example.com", password = PASSWORD, target = app) {
  return post(target, "/login").send({ email, password });
}

function refresh(token: string, target = app) {
  return post(target, "/refresh").set("Cookie", `${COOKIE}=${token}`);
}

function setCookieHeader(res: Response): string {
  const header: unknown = res.headers["set-cookie"];
  const cookies = Array.isArray(header) ? (header as string[]) : [];
  const cookie = cookies.find((value) => value.startsWith(`${COOKIE}=`));
  if (!cookie) throw new Error("no refresh cookie in the response");
  return cookie;
}

/** The refresh token the response set. */
function refreshTokenOf(res: Response): string {
  const value = setCookieHeader(res)
    .split(";")[0]
    ?.slice(COOKIE.length + 1);
  if (!value) throw new Error("refresh cookie is empty");
  return value;
}

function sessionOf(res: Response): AuthSessionResponse {
  return authSessionResponseSchema.parse(res.body);
}

function errorCode(res: Response): string {
  return apiErrorResponseSchema.parse(res.body).error.code;
}

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

const key = new TextEncoder().encode(BASE_TEST_ENV.JWT_SECRET);

/** A token signed with the real secret, with any claims we like. */
function forgeToken({
  sub = randomUUID(),
  alg = "HS256",
  typ = "at+jwt",
  iss = "pdf-chat-api",
  aud = "pdf-chat-web",
  expiresIn = "15m",
  issuedAt = Math.floor(Date.now() / 1000),
}: Partial<Record<"sub" | "alg" | "typ" | "iss" | "aud" | "expiresIn", string>> & {
  issuedAt?: number;
} = {}) {
  return new SignJWT({})
    .setProtectedHeader({ alg, typ })
    .setSubject(sub)
    .setIssuer(iss)
    .setAudience(aud)
    .setIssuedAt(issuedAt)
    .setExpirationTime(expiresIn)
    .sign(key);
}

const me = (token?: string) => {
  const req = request(app).get("/api/auth/me");
  return token ? req.set("Authorization", `Bearer ${token}`) : req;
};

// --- registration ----------------------------------------------------------

describe("POST /api/auth/register", () => {
  it("creates the account, signs in, and sets the refresh cookie", async () => {
    const res = await register(app, { email: "  Ann@Example.COM " });

    expect(res.status).toBe(201);
    const session = sessionOf(res);
    expect(session).toMatchObject({ tokenType: "Bearer", expiresIn: 900 });
    expect(session.user).toMatchObject({ name: "Ann Lee", email: "ann@example.com" });
    expect(res.headers["cache-control"]).toBe("no-store");

    const cookie = setCookieHeader(res);
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/SameSite=Strict/);
    expect(cookie).toMatch(/Path=\/api\/auth/);
    expect(cookie).not.toMatch(/Secure/); // Secure only in production
  });

  it("stores an Argon2id hash with the OWASP parameters and only a hash of the refresh token", async () => {
    const res = await register();
    const user = await db.user.findUniqueOrThrow({ where: { email: "ann@example.com" } });
    expect(user.passwordHash).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);

    const token = refreshTokenOf(res);
    const stored = await db.refreshToken.findMany({ where: { userId: user.id } });
    expect(stored.map((row) => row.tokenHash)).toEqual([sha256(token)]);
  });

  it("rejects an email that is already registered, in any letter case", async () => {
    await register();
    const res = await register(app, { email: "ANN@example.com" });
    expect(res.status).toBe(409);
    expect(errorCode(res)).toBe("CONFLICT");
    expect(await db.user.count()).toBe(1);
  });

  it("reports invalid fields", async () => {
    const res = await register(app, { email: "not-an-email", password: "short" });
    expect(res.status).toBe(400);
    const { error } = apiErrorResponseSchema.parse(res.body);
    expect(error.details?.map((detail) => detail.path).sort()).toEqual(["email", "password"]);
  });
});

// --- login -----------------------------------------------------------------

describe("POST /api/auth/login", () => {
  beforeEach(async () => {
    await register();
  });

  it("signs in with a differently written email, starting a new login", async () => {
    const res = await login("  ANN@example.com");
    expect(res.status).toBe(200);
    expect(sessionOf(res).user.email).toBe("ann@example.com");

    const families = await db.refreshToken.findMany({ distinct: ["familyId"] });
    expect(families).toHaveLength(2); // registration and this login
  });

  it("gives the same error for a wrong password and an unknown email", async () => {
    const wrong = await login("ann@example.com", "wrong password entirely");
    const unknown = await login("nobody@example.com", PASSWORD);

    for (const res of [wrong, unknown]) {
      expect(res.status).toBe(401);
      expect(errorCode(res)).toBe("INVALID_CREDENTIALS");
      expect(res.headers["set-cookie"]).toBeUndefined();
    }
    expect(apiErrorResponseSchema.parse(wrong.body).error.message).toBe(
      apiErrorResponseSchema.parse(unknown.body).error.message,
    );
  });

  it("takes similar time for a wrong password and an unknown email", async () => {
    // High limits: a 429 would answer fast and spoil the measurement.
    const target = buildApp({ LOGIN_RATE_LIMIT_MAX: "1000" });
    async function median(email: string): Promise<number> {
      const times: number[] = [];
      for (let i = 0; i < 7; i++) {
        const started = performance.now();
        const res = await login(email, "wrong password entirely", target);
        times.push(performance.now() - started);
        expect(res.status).toBe(401);
      }
      return times.sort((a, b) => a - b)[3] ?? 0;
    }
    const wrong = await median("ann@example.com");
    const unknown = await median("nobody@example.com");

    // Both pay for one Argon2 verification; without the dummy hash the unknown
    // email would answer several times faster.
    expect(unknown / wrong).toBeGreaterThan(0.6);
    expect(unknown / wrong).toBeLessThan(1.6);
  });

  it("upgrades a hash made with older Argon2 parameters", async () => {
    const weak = await hash(PASSWORD, { type: argon2id, memoryCost: 8_192, timeCost: 1 });
    await db.user.update({ where: { email: "ann@example.com" }, data: { passwordHash: weak } });

    expect((await login()).status).toBe(200);
    const user = await db.user.findUniqueOrThrow({ where: { email: "ann@example.com" } });
    expect(user.passwordHash).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
  });
});

// --- access tokens and /me -------------------------------------------------

describe("GET /api/auth/me", () => {
  it("returns the signed-in user", async () => {
    const session = sessionOf(await register());
    const res = await me(session.accessToken);
    expect(res.status).toBe(200);
    expect(meResponseSchema.parse(res.body).user).toEqual(session.user);
  });

  it("rejects a missing token, and says how to authenticate", async () => {
    const res = await me();
    expect(res.status).toBe(401);
    expect(errorCode(res)).toBe("UNAUTHORIZED");
    expect(res.headers["www-authenticate"]).toMatch(/^Bearer/);
  });

  it("rejects an expired token", async () => {
    const { user } = sessionOf(await register());
    const hourAgo = Math.floor(Date.now() / 1000) - 3600;
    const expired = await forgeToken({ sub: user.id, issuedAt: hourAgo, expiresIn: "-30m" });
    expect((await me(expired)).status).toBe(401);
  });

  it("rejects a tampered token", async () => {
    const victim = sessionOf(await register());
    const attacker = sessionOf(await register(app, { email: "eve@example.com" }));

    // Swap in the victim's ID, keeping the attacker's signature.
    const [header, payload, signature] = attacker.accessToken.split(".");
    const claims = JSON.parse(Buffer.from(payload ?? "", "base64url").toString()) as object;
    const forged = Buffer.from(JSON.stringify({ ...claims, sub: victim.user.id })).toString(
      "base64url",
    );
    expect((await me(`${header}.${forged}.${signature}`)).status).toBe(401);
  });

  it("rejects tokens with another algorithm, including none", async () => {
    const { user } = sessionOf(await register());
    const hs512 = await forgeToken({ sub: user.id, alg: "HS512" });

    const unsignedHeader = Buffer.from('{"alg":"none","typ":"at+jwt"}').toString("base64url");
    const valid = await forgeToken({ sub: user.id });
    const unsigned = `${unsignedHeader}.${valid.split(".")[1]}.`;

    expect((await me(hs512)).status).toBe(401);
    expect((await me(unsigned)).status).toBe(401);
  });

  it("rejects the wrong issuer, audience or token type", async () => {
    const { user } = sessionOf(await register());
    for (const claims of [{ iss: "someone-else" }, { aud: "another-app" }, { typ: "JWT" }]) {
      expect((await me(await forgeToken({ sub: user.id, ...claims }))).status).toBe(401);
    }
  });

  it("rejects a refresh token used as an access token", async () => {
    const res = await register();
    expect((await me(refreshTokenOf(res))).status).toBe(401);
  });

  it("rejects a valid token for a deleted account", async () => {
    const session = sessionOf(await register());
    await db.user.delete({ where: { id: session.user.id } });
    expect((await me(session.accessToken)).status).toBe(401);
  });
});

// --- refresh: rotation and reuse -------------------------------------------

describe("POST /api/auth/refresh", () => {
  it("rotates: a new access token and refresh token, and the old one stops working", async () => {
    const first = refreshTokenOf(await register());

    const res = await refresh(first);
    expect(res.status).toBe(200);
    const second = refreshTokenOf(res);
    expect(second).not.toBe(first);
    expect((await me(sessionOf(res).accessToken)).status).toBe(200);

    const old = await db.refreshToken.findUniqueOrThrow({ where: { tokenHash: sha256(first) } });
    const next = await db.refreshToken.findUniqueOrThrow({ where: { tokenHash: sha256(second) } });
    expect(old.revokedAt).not.toBeNull();
    expect(next).toMatchObject({ revokedAt: null, familyId: old.familyId });

    expect((await refresh(second)).status).toBe(200);
  });

  it("lets only one of several simultaneous refreshes succeed", async () => {
    const token = refreshTokenOf(await register());

    // Queue three refreshes behind a lock on the token's row so they really
    // overlap in the database, then release them together.
    const release = await holdRefreshTokenLock(databaseUrl, sha256(token));
    const pending = Promise.all(
      [1, 2, 3].map(async () => {
        const res = await refresh(token);
        return res;
      }),
    );
    await waitForLockWaiters(db, 3);
    await release();
    const results = await pending;

    expect(results.map((res) => res.status).sort()).toEqual([200, 401, 401]);
    // The losers presented a token that was already revoked: reuse. The whole
    // login is revoked, including the winner's new token.
    const winner = results.find((res) => res.status === 200);
    expect((await refresh(refreshTokenOf(winner as Response))).status).toBe(401);
  });

  it("detects reuse of a rotated token and revokes that login only", async () => {
    const stolen = refreshTokenOf(await register());
    const otherDevice = refreshTokenOf(await login());
    const current = refreshTokenOf(await refresh(stolen)); // the legitimate client rotates

    const replay = await refresh(stolen); // the thief replays the old token
    expect(replay.status).toBe(401);
    expect(errorCode(replay)).toBe("UNAUTHORIZED");

    expect((await refresh(current)).status).toBe(401); // the whole login is gone
    expect((await refresh(otherDevice)).status).toBe(200); // other logins are not
    expect(logs.join("")).toContain("refresh token reuse detected");
  });

  it("rejects an expired token and clears the cookie", async () => {
    const token = refreshTokenOf(await register());
    await db.refreshToken.updateMany({ data: { expiresAt: new Date(Date.now() - 1000) } });

    const res = await refresh(token);
    expect(res.status).toBe(401);
    expect(setCookieHeader(res)).toMatch(/Expires=Thu, 01 Jan 1970/);
  });

  it("rejects a missing, malformed or unknown token", async () => {
    await register();
    expect((await post(app, "/refresh")).status).toBe(401);
    expect((await refresh("not-a-token")).status).toBe(401);
    expect((await refresh("A".repeat(43))).status).toBe(401);
  });
});

// --- logout ----------------------------------------------------------------

describe("POST /api/auth/logout", () => {
  it("revokes the login and clears the cookie", async () => {
    const token = refreshTokenOf(await register());

    const res = await post(app, "/logout").set("Cookie", `${COOKIE}=${token}`);
    expect(res.status).toBe(204);
    expect(setCookieHeader(res)).toMatch(/Expires=Thu, 01 Jan 1970/);
    expect((await refresh(token)).status).toBe(401);
  });

  it("ends only its own login", async () => {
    const laptop = refreshTokenOf(await register());
    const phone = refreshTokenOf(await login());

    await post(app, "/logout").set("Cookie", `${COOKIE}=${laptop}`);
    expect((await refresh(phone)).status).toBe(200);
  });

  it("succeeds without a cookie", async () => {
    expect((await post(app, "/logout")).status).toBe(204);
  });
});

// --- CSRF: Origin check ----------------------------------------------------

describe("Origin check", () => {
  it.each(["/register", "/login", "/refresh", "/logout"])(
    "refuses POST %s from another origin or with no origin",
    async (path) => {
      const token = refreshTokenOf(await register(app, { email: `${randomUUID()}@example.com` }));
      for (const origin of ["https://evil.example", "http://localhost:3001", null]) {
        const req = request(app).post(`/api/auth${path}`).set("Cookie", `${COOKIE}=${token}`);
        const res = await (origin ? req.set("Origin", origin) : req).send({
          name: "x",
          email: "x@example.com",
          password: PASSWORD,
        });
        expect(res.status).toBe(403);
        expect(errorCode(res)).toBe("FORBIDDEN");
      }
      // The refused requests changed nothing: the token still works.
      expect((await refresh(token)).status).toBe(200);
    },
  );
});

// --- rate limits -----------------------------------------------------------

describe("auth rate limits", () => {
  it("limits failed logins per IP, and successful ones do not count", async () => {
    const limited = buildApp({ LOGIN_RATE_LIMIT_MAX: "3" });
    await register(limited);
    const from = (ip: string, password: string) =>
      login("ann@example.com", password, limited).set("X-Forwarded-For", ip);

    for (let i = 0; i < 5; i++) expect((await from("203.0.113.1", PASSWORD)).status).toBe(200);
    for (let i = 0; i < 3; i++) expect((await from("203.0.113.1", "wrong")).status).toBe(401);
    const res = await from("203.0.113.1", PASSWORD);
    expect(res.status).toBe(429);
    expect(errorCode(res)).toBe("RATE_LIMITED");
  });

  it("limits failed logins per account across IPs", async () => {
    const limited = buildApp({ LOGIN_RATE_LIMIT_MAX: "3" });
    await register(limited);
    for (let i = 1; i <= 3; i++) {
      const res = await login("ann@example.com", "wrong", limited).set(
        "X-Forwarded-For",
        `198.51.100.${i}`,
      );
      expect(res.status).toBe(401);
    }
    const res = await login("ANN@example.com", PASSWORD, limited).set(
      "X-Forwarded-For",
      "198.51.100.99",
    );
    expect(res.status).toBe(429);
  });

  it("limits registrations per IP", async () => {
    const limited = buildApp({ REGISTER_RATE_LIMIT_MAX: "2" });
    for (let i = 0; i < 2; i++) {
      expect((await register(limited, { email: `user${i}@example.com` })).status).toBe(201);
    }
    expect((await register(limited, { email: "user9@example.com" })).status).toBe(429);
  });

  it("limits refreshes per IP", async () => {
    const limited = buildApp({ REFRESH_RATE_LIMIT_MAX: "2" });
    let token = refreshTokenOf(await register(limited));
    for (let i = 0; i < 2; i++) {
      const res = await refresh(token, limited);
      expect(res.status).toBe(200);
      token = refreshTokenOf(res);
    }
    expect((await refresh(token, limited)).status).toBe(429);
  });
});

// --- no secrets in responses or logs ---------------------------------------

describe("secrets", () => {
  it("never appear in responses or logs, apart from the access token in its response", async () => {
    const responses: Response[] = [];
    const record = async (pending: Promise<Response> | request.Test) => {
      const res = await pending;
      responses.push(res);
      return res;
    };

    const registered = await record(register());
    const firstToken = refreshTokenOf(registered);
    const loggedIn = await record(login());
    const rotated = await record(refresh(firstToken));
    await record(refresh(firstToken)); // reuse: logged as a warning
    await record(me(sessionOf(loggedIn).accessToken));
    await record(login("ann@example.com", "a wrong password here"));
    await record(register(app, { password: "too short" }));
    await record(post(app, "/logout").set("Cookie", `${COOKIE}=${refreshTokenOf(loggedIn)}`));

    const user = await db.user.findUniqueOrThrow({ where: { email: "ann@example.com" } });
    const tokens = [firstToken, refreshTokenOf(loggedIn), refreshTokenOf(rotated)];
    const accessTokens = [registered, loggedIn, rotated].map((res) => sessionOf(res).accessToken);
    const secrets = [
      PASSWORD,
      "a wrong password here",
      user.passwordHash,
      "$argon2id$",
      ...tokens,
      ...tokens.map(sha256),
    ];

    const logText = logs.join("");
    expect(logText.length).toBeGreaterThan(0);
    for (const secret of [...secrets, ...accessTokens]) expect(logText).not.toContain(secret);

    for (const res of responses) {
      for (const secret of secrets) expect(res.text).not.toContain(secret);
    }
  });
});
