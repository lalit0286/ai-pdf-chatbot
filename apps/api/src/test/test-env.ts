/** Variables every test app needs. Test-only values, never used outside tests. */
export const BASE_TEST_ENV = {
  NODE_ENV: "test",
  JWT_SECRET: "test-only-jwt-secret-with-at-least-32-characters",
} as const;
