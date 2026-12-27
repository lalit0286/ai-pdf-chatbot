import { z } from "zod";

/**
 * Password length limits, in characters (Unicode code points). 15 is the
 * NIST SP 800-63B-4 / OWASP minimum for passwords used without a second
 * factor; there are deliberately no composition rules. The maximum bounds
 * hashing cost while allowing long passphrases.
 */
export const PASSWORD_MIN_LENGTH = 15;
export const PASSWORD_MAX_LENGTH = 128;

const characterCount = (value: string) => [...value].length;

/**
 * Trimmed and lower-cased, so "Ann@Example.com " and "ann@example.com" are the
 * same account. Applied by the schema itself, so the API stores and looks up
 * exactly what the database's normalization check expects.
 */
export const emailSchema = z
  .string({ error: "Enter your email address." })
  .trim()
  .toLowerCase()
  .min(1, { error: "Enter your email address." })
  .max(254, { error: "Email addresses can be at most 254 characters." })
  .pipe(z.email({ error: "Enter a valid email address, like name@example.com." }));

/** For new passwords: the length policy, nothing else. */
export const newPasswordSchema = z
  .string({ error: "Enter a password." })
  .refine((value) => characterCount(value) >= PASSWORD_MIN_LENGTH, {
    error: `Use at least ${PASSWORD_MIN_LENGTH} characters. A few unrelated words work well.`,
  })
  .refine((value) => characterCount(value) <= PASSWORD_MAX_LENGTH, {
    error: `Use at most ${PASSWORD_MAX_LENGTH} characters.`,
  });

export const registerRequestSchema = z.object({
  name: z
    .string({ error: "Enter your name." })
    .trim()
    .min(1, { error: "Enter your name." })
    .max(100, { error: "Names can be at most 100 characters." }),
  email: emailSchema,
  password: newPasswordSchema,
});

/**
 * Login checks only presence and the upper bound. The length policy is not
 * repeated here, so changing it never locks out existing accounts.
 */
export const loginRequestSchema = z.object({
  email: emailSchema,
  password: z
    .string({ error: "Enter your password." })
    .min(1, { error: "Enter your password." })
    .refine((value) => characterCount(value) <= PASSWORD_MAX_LENGTH, {
      error: `Passwords are at most ${PASSWORD_MAX_LENGTH} characters.`,
    }),
});

export const authUserSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  email: z.string(),
  createdAt: z.iso.datetime(),
});

/** Returned by register, login and refresh. The refresh token travels only in its cookie. */
export const authSessionResponseSchema = z.object({
  accessToken: z.string().min(1),
  tokenType: z.literal("Bearer"),
  /** Seconds until the access token expires. */
  expiresIn: z.number().int().positive(),
  user: authUserSchema,
});

export const meResponseSchema = z.object({ user: authUserSchema });

export type RegisterRequest = z.infer<typeof registerRequestSchema>;
export type LoginRequest = z.infer<typeof loginRequestSchema>;
export type AuthUser = z.infer<typeof authUserSchema>;
export type AuthSessionResponse = z.infer<typeof authSessionResponseSchema>;
export type MeResponse = z.infer<typeof meResponseSchema>;
