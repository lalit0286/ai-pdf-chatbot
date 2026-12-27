import { randomBytes } from "node:crypto";
import { argon2id, hash, needsRehash, verify } from "argon2";

/**
 * Argon2id with the first configuration in the OWASP Password Storage Cheat
 * Sheet: 19 MiB of memory, 2 iterations, 1 degree of parallelism. Raising
 * these later is safe: needsRehash() upgrades each hash at the next login.
 */
export const ARGON2_OPTIONS = {
  type: argon2id,
  memoryCost: 19_456,
  timeCost: 2,
  parallelism: 1,
} as const;

/**
 * NFKC so that the same password typed on different keyboards or systems
 * (precomposed vs combining accents, full-width characters) hashes the same,
 * as NIST SP 800-63B recommends.
 */
const normalize = (password: string) => password.normalize("NFKC");

export function hashPassword(password: string): Promise<string> {
  return hash(normalize(password), ARGON2_OPTIONS);
}

/** False for a wrong password and for a malformed hash; never throws. */
export async function verifyPassword(passwordHash: string, password: string): Promise<boolean> {
  try {
    return await verify(passwordHash, normalize(password));
  } catch {
    return false;
  }
}

export function hashNeedsUpgrade(passwordHash: string): boolean {
  return needsRehash(passwordHash, ARGON2_OPTIONS);
}

/**
 * A hash of a random password nobody knows. Logins for unknown emails are
 * verified against it, so they cost one Argon2 verification exactly like a
 * wrong password, and the response time does not reveal which emails exist.
 */
export function createDummyHash(): Promise<string> {
  return hashPassword(randomBytes(32).toString("base64url"));
}
