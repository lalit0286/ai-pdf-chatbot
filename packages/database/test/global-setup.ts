import { prepareTestDatabase, resolveTestDatabaseUrl } from "../src/testing";

/** Runs once before any test file: refuses unsafe URLs, then migrates the test database. */
export default async function setup(): Promise<void> {
  await prepareTestDatabase(resolveTestDatabaseUrl(process.env));
}
