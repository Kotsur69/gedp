import { describe, expect, it } from "vitest";
import { DEFAULT_E2E_DATABASE_URL, e2eDatabase } from "../setup/e2e-db-url";

describe("e2eDatabase", () => {
  it("accepts the local default and derives the maintenance URL on the same server", () => {
    const db = e2eDatabase(DEFAULT_E2E_DATABASE_URL);
    expect(db.name).toBe("gedp_e2e");
    expect(db.url).toBe(DEFAULT_E2E_DATABASE_URL);
    expect(db.maintenanceUrl).toBe("postgresql://gedp@127.0.0.1:5432/postgres");
    expect(db.appUrl).toBe("postgresql://gedp_app@127.0.0.1:5432/gedp_e2e");
  });

  it("derives the gedp_app URL without the owner's password", () => {
    expect(e2eDatabase("postgresql://gedp:owner-pw@localhost:5432/gedp_e2e").appUrl).toBe(
      "postgresql://gedp_app@localhost:5432/gedp_e2e",
    );
  });

  it("takes an explicit gedp_app URL for the same local database", () => {
    const app = "postgresql://gedp_app:app-pw@localhost:5432/gedp_e2e";
    expect(e2eDatabase("postgresql://gedp@localhost:5432/gedp_e2e", app).appUrl).toBe(app);
  });

  it.each([
    ["another role", "postgresql://gedp@localhost:5432/gedp_e2e"],
    ["another database", "postgresql://gedp_app@localhost:5432/other_e2e"],
    ["a remote host", "postgresql://gedp_app@db.example.com:5432/gedp_e2e"],
    ["another local port", "postgresql://gedp_app@localhost:5433/gedp_e2e"],
    ["query parameters", "postgresql://gedp_app@localhost:5432/gedp_e2e?host=db.example.com"],
  ])("refuses an app URL with %s", (_label, app) => {
    expect(() => e2eDatabase("postgresql://gedp@localhost:5432/gedp_e2e", app)).toThrow(/E2E_APP_DATABASE_URL/);
  });

  it("does not echo a malformed URL, which may hold a password", () => {
    expect(() => e2eDatabase("postgresql://gedp:s3cret@[bad/x", undefined)).toThrow(/^E2E_DATABASE_URL is not a valid URL$/);
  });

  it("accepts IPv6 loopback", () => {
    expect(e2eDatabase("postgresql://gedp@[::1]:5432/gedp_e2e", undefined).name).toBe("gedp_e2e");
  });

  it("keeps credentials in the maintenance URL", () => {
    expect(e2eDatabase("postgresql://gedp:pw@localhost:5433/my_e2e").maintenanceUrl).toBe(
      "postgresql://gedp:pw@localhost:5433/postgres",
    );
  });

  it.each([
    ["a remote host (Supabase pooler)", "postgresql://postgres.ref:pw@aws-0-eu.pooler.supabase.com:5432/gedp_e2e"],
    ["a database without e2e in its name", "postgresql://gedp@localhost:5432/gedp"],
    ["the dev database", "postgresql://gedp@localhost:5432/postgres"],
    ["query parameters that can redirect pg", "postgresql://gedp@localhost:5432/gedp_e2e?host=db.example.com"],
    ["a name that is not a plain identifier", "postgresql://gedp@localhost:5432/gedp_e2e%22%3B"],
    ["an uppercase name", "postgresql://gedp@localhost:5432/GEDP_E2E"],
    ["an empty database name", "postgresql://gedp@localhost:5432/"],
    ["a percent-encoded host", "postgresql://gedp@%6c%6f%63%61%6c%68%6f%73%74:5432/gedp_e2e"],
  ])("refuses %s", (_label, url) => {
    expect(() => e2eDatabase(url, undefined)).toThrow(/E2E_DATABASE_URL/);
  });
});
