import { databasePoolConfig } from "./prisma.service.js";

describe("databasePoolConfig", () => {
  it("builds a small recyclable pool from DATABASE_URL for AlloyDB Express", () => {
    expect(databasePoolConfig({ DATABASE_URL: "postgresql://u:p@127.0.0.1:5432/postgres" })).toEqual({
      connectionString: "postgresql://u:p@127.0.0.1:5432/postgres",
      max: 3,
      idleTimeoutMillis: 10_000,
      connectionTimeoutMillis: 60_000
    });
  });

  it("respects DB_POOL_MAX override", () => {
    expect(databasePoolConfig({ DATABASE_URL: "postgresql://u:p@localhost/db", DB_POOL_MAX: "5" }).max).toBe(5);
  });

  it("throws when DATABASE_URL is missing", () => {
    expect(() => databasePoolConfig({})).toThrow("DATABASE_URL is required");
  });
});
