import { randomUUID } from "node:crypto";
import { errors, jwtVerify, SignJWT } from "jose";
import { z } from "zod";
import type { Env } from "../../config/env";

/** The one algorithm accepted. Fixed, never read from the token's header. */
export const ACCESS_TOKEN_ALGORITHM = "HS256";
/** RFC 9068 media type, so a different kind of JWT signed with the same key is rejected. */
export const ACCESS_TOKEN_TYPE = "at+jwt";

export interface IssuedAccessToken {
  token: string;
  /** Seconds until expiry. */
  expiresIn: number;
}

export interface AccessTokens {
  issue(userId: string): Promise<IssuedAccessToken>;
  /** The user ID for a valid token; null for missing, expired, tampered or foreign ones. */
  verify(token: string): Promise<string | null>;
}

type TokenEnv = Pick<
  Env,
  "JWT_SECRET" | "JWT_ISSUER" | "JWT_AUDIENCE" | "ACCESS_TOKEN_TTL_SECONDS"
>;

const subject = z.uuid();

export function createAccessTokens(env: TokenEnv): AccessTokens {
  const key = new TextEncoder().encode(env.JWT_SECRET);

  return {
    async issue(userId) {
      const token = await new SignJWT({})
        .setProtectedHeader({ alg: ACCESS_TOKEN_ALGORITHM, typ: ACCESS_TOKEN_TYPE })
        .setSubject(userId)
        .setIssuer(env.JWT_ISSUER)
        .setAudience(env.JWT_AUDIENCE)
        .setIssuedAt()
        .setExpirationTime(`${env.ACCESS_TOKEN_TTL_SECONDS}s`)
        .setJti(randomUUID())
        .sign(key);
      return { token, expiresIn: env.ACCESS_TOKEN_TTL_SECONDS };
    },

    async verify(token) {
      try {
        const { payload } = await jwtVerify(token, key, {
          algorithms: [ACCESS_TOKEN_ALGORITHM],
          issuer: env.JWT_ISSUER,
          audience: env.JWT_AUDIENCE,
          typ: ACCESS_TOKEN_TYPE,
          requiredClaims: ["sub", "exp", "iat"],
          // Small allowance for clock drift between API instances.
          clockTolerance: 5,
        });
        const parsed = subject.safeParse(payload.sub);
        return parsed.success ? parsed.data : null;
      } catch (error) {
        // Every JOSE failure (bad signature, expiry, wrong alg/iss/aud) is just "not valid".
        if (error instanceof errors.JOSEError) return null;
        throw error;
      }
    },
  };
}
