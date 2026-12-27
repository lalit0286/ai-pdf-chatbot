import { describe, expect, it } from "vitest";
import { createTestDocument, createUser, useTestDatabase } from "./helpers";

const db = useTestDatabase();

// Prisma's pg adapter sends dates without a UTC offset. If the session's time
// zone were not UTC, PostgreSQL would read them as local time and store every
// timestamp shifted (by 5.5 hours on a server set to Asia/Kolkata). These
// fail on such a server unless the client pins the session to UTC.
describe("timestamps", () => {
  it("runs every session in UTC, whatever the server's own time zone", async () => {
    const [row] = await db.$queryRaw<
      { zone: string }[]
    >`SELECT current_setting('TimeZone') AS zone`;
    expect(row?.zone).toBe("UTC");
  });

  it("stores the instant a Date names, matching the database clock", async () => {
    const sent = new Date();
    const [row] = await db.$queryRaw<{ drift: number }[]>`
      SELECT abs(extract(epoch FROM (${sent}::timestamptz - now())))::float AS drift`;
    expect(row?.drift).toBeLessThan(5);

    const user = await createUser(db);
    const document = await createTestDocument(db, user.id);
    const [stored] = await db.$queryRaw<{ drift: number }[]>`
      SELECT abs(extract(epoch FROM (created_at - now())))::float AS drift
        FROM documents WHERE id = ${document.id}::uuid`;
    expect(stored?.drift).toBeLessThan(5);
  });
});
