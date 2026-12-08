import { afterEach, describe, expect, it, vi } from "vitest";
import { assertNoPublicSecrets, databaseRole, readEnv, readSmtpConfig, validateEnvAtStartup } from "./env";
import { assertEnvOrExit } from "./instrumentation-node";

const valid = { DATABASE_URL: "postgresql://gedp_app:p@h/db", AUTH_SECRET: "x".repeat(32) };
// Synthetic values; the password is a marker so the tests can prove it never appears in an error.
const SMTP_PASSWORD = "abcdwxyzabcdwxyz";
const smtp = {
  MAIL_TRANSPORT: "smtp",
  SMTP_USER: "gedp.notifications@example.com",
  SMTP_PASSWORD,
  MAIL_FROM: "GEDP <gedp.notifications@example.com>",
};
const APP_URL = { GEDP_APP_URL: "https://gedp.example.com" };
// Synthetic marker value (43 characters, like `openssl rand -base64 32` without padding).
const CRON_SECRET = "cronSecretMarker0123456789abcdefghijklmnopq";
// Production must be able to send mail (v2-10) and authenticate its cron (v2-10a), so its fixture
// carries a complete mail setup and a cron secret.
const production = { ...valid, NODE_ENV: "production", ...smtp, ...APP_URL, CRON_SECRET };

describe("readEnv", () => {
  it("accepts a complete environment and defaults NODE_ENV", () => {
    expect(readEnv(valid)).toEqual({ ...valid, NODE_ENV: "development" });
  });

  it.each(["DATABASE_URL", "AUTH_SECRET"])("fails fast when %s is missing", (name) => {
    expect(() => readEnv({ ...valid, [name]: undefined })).toThrow(new RegExp(name));
  });

  it("reports every missing variable in one error", () => {
    expect(() => readEnv({})).toThrow(/DATABASE_URL[\s\S]*AUTH_SECRET/);
  });

  it("requires a 32 character AUTH_SECRET in production only", () => {
    expect(() => readEnv({ ...valid, NODE_ENV: "production", AUTH_SECRET: "x".repeat(31) })).toThrow(/AUTH_SECRET/);
    expect(readEnv(production).NODE_ENV).toBe("production");
    expect(readEnv({ ...valid, AUTH_SECRET: "short" }).AUTH_SECRET).toBe("short");
  });

  it("rejects an unknown NODE_ENV", () => {
    expect(() => readEnv({ ...valid, NODE_ENV: "staging" })).toThrow(/NODE_ENV/);
  });

  it.each([
    "NEXT_PUBLIC_AUTH_SECRET",
    "NEXT_PUBLIC_DATABASE_URL",
    "NEXT_PUBLIC_API_KEY",
    "NEXT_PUBLIC_SUPABASE_SERVICE_ROLE",
    "NEXT_PUBLIC_SIGNING_KEY",
  ])("refuses %s: secrets never take the NEXT_PUBLIC_ prefix", (name) => {
    expect(() => readEnv({ ...valid, [name]: "v" })).toThrow(/NEXT_PUBLIC_/);
  });

  it("allows harmless NEXT_PUBLIC_ variables", () => {
    expect(() => readEnv({ ...valid, NEXT_PUBLIC_APP_NAME: "GEDP" })).not.toThrow();
  });
});

// Supabase project refs are 20 lowercase alphanumerics (synthetic value).
const REF = "abcdefghijklmnopqrst";

describe("readEnv: database role in production (SEC-03)", () => {
  it.each([
    "postgresql://gedp_app:p@localhost:5432/gedp?schema=public",
    "postgres://gedp_app:p@h/db",
    // Supabase pooler (Supavisor) form: <role>.<project-ref>, with TLS parameters
    `postgresql://gedp_app.${REF}:p@aws-0-eu-central-1.pooler.supabase.com:6543/postgres?schema=public&uselibpqcompat=true&sslmode=require`,
    "postgresql://gedp_app:p@db.internal:5432/gedp?sslmode=verify-full&sslrootcert=/etc/ssl/db-ca.crt&connect_timeout=10",
  ])("accepts the app role: %s", (url) => {
    expect(readEnv({ ...production, DATABASE_URL: url }).DATABASE_URL).toBe(url);
  });

  it.each([
    ["the schema owner", "postgresql://gedp:p@localhost:5432/gedp", /got "gedp"/],
    ["the Supabase owner", `postgresql://postgres.${REF}:p@pooler.supabase.com:5432/postgres`, /got "postgres"/],
    ["a look-alike role", "postgresql://gedp_app_owner:p@h/db", /got "gedp_app_owner"/],
    ["a dotted look-alike that is no pooler suffix", "postgresql://gedp_app.x:p@h/db", /got "gedp_app\.x"/],
    ["no role (pg would fall back to PGUSER)", "postgresql://h/db", /got no role/],
    ["an empty user part", "postgresql://:p@h/db", /got no role/],
    ["an empty role before the pooler suffix", `postgresql://.${REF}:p@h/db`, /got no role/],
    ["malformed percent-encoding", "postgresql://gedp%zz:p@h/db", /not valid percent-encoding/],
    ["a trailing percent", "postgresql://gedp_app%:p@h/db", /not valid percent-encoding/],
    ["a role smuggled in ?user=", "postgresql://gedp_app:p@h/db?user=postgres", /\?user=/],
    ["a redirect via ?host=", "postgresql://gedp_app:p@h/db?host=evil.example.com", /\["host"\] are not allowed/],
    ["startup options", "postgresql://gedp_app:p@h/db?options=-c%20role%3Dpostgres", /\["options"\] are not allowed/],
    ["a non-URL connection string", "host=h user=gedp_app", /postgresql:\/\/ URL/],
    ["another protocol", "mysql://gedp_app:p@h/db", /postgresql:\/\/ URL/],
  ])("refuses %s", (_label, url, message) => {
    expect(() => readEnv({ ...production, DATABASE_URL: url })).toThrow(message);
  });

  it("refuses to run with the owner URL in the app's environment", () => {
    expect(() => readEnv({ ...production, MIGRATE_DATABASE_URL: "postgresql://gedp:p@h/db" })).toThrow(
      /MIGRATE_DATABASE_URL: the owner URL must not reach the running app/,
    );
    // Development keeps it next to the app URL; only production is strict.
    expect(() => readEnv({ ...valid, MIGRATE_DATABASE_URL: "postgresql://gedp:p@h/db" })).not.toThrow();
  });

  it("keeps a malformed user part in the aggregated error instead of a bare URIError", () => {
    expect(() =>
      readEnv({ ...production, DATABASE_URL: "postgresql://gedp%zz:p@h/db", AUTH_SECRET: "short" }),
    ).toThrow(/Invalid environment:[\s\S]*AUTH_SECRET[\s\S]*percent-encoding/);
  });

  it("lists the role problem together with the other production problems", () => {
    expect(() =>
      readEnv({ ...production, DATABASE_URL: "postgresql://gedp:p@h/db", AUTH_SECRET: "short" }),
    ).toThrow(/AUTH_SECRET[\s\S]*DATABASE_URL: the app must connect as the least-privilege role "gedp_app"/);
  });

  it("leaves development and test free to use any role", () => {
    const owner = "postgresql://gedp:p@localhost:5432/gedp";
    expect(readEnv({ ...valid, DATABASE_URL: owner }).DATABASE_URL).toBe(owner);
    expect(readEnv({ ...valid, NODE_ENV: "test", DATABASE_URL: owner }).DATABASE_URL).toBe(owner);
  });

  it("never echoes the password in the error", () => {
    expect(() => readEnv({ ...production, DATABASE_URL: "postgresql://postgres:s3cr3t-pw@h/db" })).toThrow(
      expect.objectContaining({ message: expect.not.stringContaining("s3cr3t-pw") }),
    );
  });
});

describe("databaseRole", () => {
  it("reads the role, strips the pooler's project suffix and decodes it", () => {
    expect(databaseRole("postgresql://gedp_app:p@h/db")).toBe("gedp_app");
    expect(databaseRole(`postgresql://gedp_app.${REF}:p@h/db`)).toBe("gedp_app");
    // Not a 20-character project ref: on a direct connection the whole name is the role.
    expect(databaseRole("postgresql://gedp_app.ref123:p@h/db")).toBe("gedp_app.ref123");
    expect(databaseRole("postgresql://gedp%5Fapp:p@h/db")).toBe("gedp_app");
    expect(databaseRole("postgresql://h/db")).toBeNull();
  });
});

describe("assertNoPublicSecrets", () => {
  it("checks names only, so it works without runtime secrets", () => {
    expect(() => assertNoPublicSecrets({})).not.toThrow();
    expect(() => assertNoPublicSecrets({ NEXT_PUBLIC_DB_PASSWORD: "p" })).toThrow(/NEXT_PUBLIC_DB_PASSWORD/);
  });
});

describe("validateEnvAtStartup", () => {
  it("skips the runtime variables during next build", () => {
    expect(validateEnvAtStartup({ NEXT_PHASE: "phase-production-build" })).toBeUndefined();
  });

  it("still refuses secret-looking NEXT_PUBLIC_ names during next build", () => {
    expect(() =>
      validateEnvAtStartup({ NEXT_PHASE: "phase-production-build", NEXT_PUBLIC_API_TOKEN: "t" }),
    ).toThrow(/NEXT_PUBLIC_API_TOKEN/);
  });

  it("validates at runtime", () => {
    expect(() => validateEnvAtStartup({})).toThrow(/Invalid environment/);
  });
});

describe("assertEnvOrExit", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("logs the problems and exits with code 1 when a required variable is missing", () => {
    vi.stubEnv("NEXT_PHASE", "");
    vi.stubEnv("DATABASE_URL", "");
    const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);

    assertEnvOrExit();

    expect(log).toHaveBeenCalledWith(expect.stringMatching(/DATABASE_URL/));
    expect(exit).toHaveBeenCalledWith(1);
  });

  it("does nothing when the environment is valid", () => {
    vi.stubEnv("NEXT_PHASE", "");
    vi.stubEnv("DATABASE_URL", valid.DATABASE_URL);
    vi.stubEnv("AUTH_SECRET", valid.AUTH_SECRET);
    vi.stubEnv("NODE_ENV", "test");
    const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);

    assertEnvOrExit();

    expect(exit).not.toHaveBeenCalled();
  });
});


describe("readSmtpConfig (MAIL_TRANSPORT=smtp, D17)", () => {
  it("defaults to Gmail on 465 with implicit TLS", () => {
    expect(readSmtpConfig(smtp)).toEqual({
      host: "smtp.gmail.com",
      port: 465,
      secure: true,
      user: "gedp.notifications@example.com",
      password: SMTP_PASSWORD,
      from: { name: "GEDP", address: "gedp.notifications@example.com" },
    });
  });

  it("takes another host and port; only 465 is implicit TLS", () => {
    const config = readSmtpConfig({ ...smtp, SMTP_HOST: " smtp.example.com ", SMTP_PORT: "587" });
    expect(config).toMatchObject({ host: "smtp.example.com", port: 587, secure: false });
  });

  it.each([
    ["GEDP <a@example.com>", { name: "GEDP", address: "a@example.com" }],
    ['"GEDP, HR" <a@example.com>', { name: "GEDP, HR", address: "a@example.com" }],
    ["GEDP 2027 Notifications<a@example.com>", { name: "GEDP 2027 Notifications", address: "a@example.com" }],
    ["a@example.com", { name: "", address: "a@example.com" }],
    ['"GEDP"<a@example.com>', { name: "GEDP", address: "a@example.com" }],
  ])("parses MAIL_FROM %s", (MAIL_FROM, from) => {
    expect(readSmtpConfig({ ...smtp, MAIL_FROM }).from).toEqual(from);
  });

  it("parses a hostile MAIL_FROM in linear time", () => {
    const started = performance.now();
    expect(() => readSmtpConfig({ ...smtp, MAIL_FROM: `a${" ".repeat(100_000)}a` })).toThrow(/MAIL_FROM/);
    expect(performance.now() - started).toBeLessThan(500);
  });

  it.each(["SMTP_USER", "SMTP_PASSWORD", "MAIL_FROM"])("requires %s", (name) => {
    expect(() => readSmtpConfig({ ...smtp, [name]: undefined })).toThrow(new RegExp(name));
    expect(() => readSmtpConfig({ ...smtp, [name]: "   " })).toThrow(new RegExp(name));
  });

  it.each([
    ["SMTP_PORT", "0"],
    ["SMTP_PORT", "65536"],
    ["SMTP_PORT", "465abc"],
    ["SMTP_HOST", "smtp.gmail.com/evil"],
    ["SMTP_HOST", "smtp gmail com"],
    ["MAIL_FROM", "not-an-address"],
    ["MAIL_FROM", "GEDP <a@example.com>\r\nBcc: x@example.com"],
    ["MAIL_FROM", "GEDP <a@example.com, b@example.com>"],
    ["SMTP_USER", "a@example.com\nRCPT TO:<x@example.com>"],
  ])("refuses %s=%j", (name, value) => {
    expect(() => readSmtpConfig({ ...smtp, [name]: value })).toThrow(new RegExp(name));
  });

  it("names every problem in one error and never echoes a value", () => {
    let message = "";
    try {
      readSmtpConfig({ SMTP_PASSWORD, SMTP_PORT: "x" });
    } catch (error: unknown) {
      message = String(error);
    }
    expect(message).toMatch(/SMTP_USER[\s\S]*MAIL_FROM[\s\S]*SMTP_PORT/);
    expect(message).not.toContain(SMTP_PASSWORD);
  });
});

describe("readEnv: mail in production (v2-10, checked at startup)", () => {
  it("accepts a complete SMTP configuration", () => {
    expect(() => readEnv(production)).not.toThrow();
  });

  it("stops the server when MAIL_TRANSPORT=smtp and a setting is missing, without the password", () => {
    expect(() => readEnv({ ...production, SMTP_USER: undefined, MAIL_FROM: "" })).toThrow(/SMTP_USER[\s\S]*MAIL_FROM/);
    expect(() => readEnv({ ...production, MAIL_FROM: undefined })).toThrow(
      expect.objectContaining({ message: expect.not.stringContaining(SMTP_PASSWORD) }),
    );
  });

  it.each([
    ["unset", undefined, /MAIL_TRANSPORT: is required in production/],
    ["unknown", "sendgrid", /MAIL_TRANSPORT must be one of dev, smtp, graph/],
    ["the graph stub", "graph", /graph is not implemented yet \(Q-01\)/],
    ["the dev outbox", "dev", /dev is refused in production/],
  ])("refuses a transport that cannot deliver: %s", (_label, MAIL_TRANSPORT, message) => {
    expect(() => readEnv({ ...production, MAIL_TRANSPORT })).toThrow(message);
  });

  it("allows the dev outbox only with the explicit E2E opt-in", () => {
    const e2e = { ...valid, NODE_ENV: "production", ...APP_URL, CRON_SECRET, MAIL_TRANSPORT: "dev" };
    expect(() => readEnv({ ...e2e, MAIL_DEV_ALLOW_IN_PRODUCTION: "true" })).not.toThrow();
    expect(() => readEnv({ ...e2e, MAIL_DEV_ALLOW_IN_PRODUCTION: "1" })).toThrow(/dev is refused/);
  });

  it.each([
    [undefined, /GEDP_APP_URL: is required in production/],
    ["http://gedp.example.com", /GEDP_APP_URL must use https/],
    ["gedp.example.com", /GEDP_APP_URL must be an absolute URL/],
    ["https://user:secret@gedp.example.com", /GEDP_APP_URL must not contain credentials/],
    ["https://gedp.example.com/?a=1", /GEDP_APP_URL must not have a query or fragment/],
  ])("requires a valid link base: GEDP_APP_URL=%j", (GEDP_APP_URL, message) => {
    expect(() => readEnv({ ...production, GEDP_APP_URL })).toThrow(message);
  });

  it("refuses a localhost link base in production, except for the E2E opt-in", () => {
    const local = { GEDP_APP_URL: "http://localhost:3000" };
    expect(() => readEnv({ ...production, ...local })).toThrow(/must not point to localhost in production/);
    const e2e = { ...production, ...local, MAIL_TRANSPORT: "dev", MAIL_DEV_ALLOW_IN_PRODUCTION: "true" };
    expect(() => readEnv(e2e)).not.toThrow();
  });

  it("never echoes a rejected GEDP_APP_URL's credentials", () => {
    expect(() => readEnv({ ...production, GEDP_APP_URL: "https://user:topsecret@gedp.example.com" })).toThrow(
      expect.objectContaining({ message: expect.not.stringContaining("topsecret") }),
    );
  });

  it("lists every mail problem in one error", () => {
    expect(() => readEnv({ ...valid, NODE_ENV: "production" })).toThrow(/MAIL_TRANSPORT[\s\S]*GEDP_APP_URL/);
  });

  it("development and test start without any mail setting (dev outbox, local link)", () => {
    expect(() => readEnv(valid)).not.toThrow();
    expect(() => readEnv({ ...valid, NODE_ENV: "test", MAIL_TRANSPORT: "smtp" })).not.toThrow();
  });

  it("the startup check exits a production server whose mail cannot be sent, naming the variable", () => {
    for (const [name, value] of Object.entries({ ...production, MAIL_TRANSPORT: "", NEXT_PHASE: "" })) {
      vi.stubEnv(name, value);
    }
    const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      assertEnvOrExit();
      expect(log).toHaveBeenCalledWith(expect.stringMatching(/MAIL_TRANSPORT: is required in production/));
      expect(log).toHaveBeenCalledWith(expect.not.stringContaining(SMTP_PASSWORD));
      expect(exit).toHaveBeenCalledWith(1);
    } finally {
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
    }
  });
});

describe("readEnv: cron secret in production (v2-10a, checked at startup)", () => {
  it("accepts a long random secret", () => {
    expect(() => readEnv(production)).not.toThrow();
  });

  it.each([
    ["unset", undefined, /CRON_SECRET: is required in production/],
    ["empty", "", /CRON_SECRET: is required in production/],
    ["blank", "   ", /CRON_SECRET: is required in production/],
    ["31 characters", "c".repeat(31), /CRON_SECRET: must be at least 32 characters in production/],
    ["with a space", `${"c".repeat(20)} ${"c".repeat(20)}`, /CRON_SECRET: must be visible ASCII without spaces/],
    ["with a trailing newline", `${"c".repeat(40)}\n`, /CRON_SECRET: must be visible ASCII without spaces/],
    ["non-ASCII", `${"c".repeat(40)}ż`, /CRON_SECRET: must be visible ASCII without spaces/],
    ["one repeated character", "a".repeat(44), /CRON_SECRET: looks guessable/],
    ["a repeated short word", "abc1".repeat(11), /CRON_SECRET: looks guessable/],
  ])("refuses a secret that is %s", (_label, secret, message) => {
    expect(() => readEnv({ ...production, CRON_SECRET: secret })).toThrow(message);
  });

  it("never echoes the rejected secret", () => {
    const shortSecret = "shortCronSecretMarker";
    expect(() => readEnv({ ...production, CRON_SECRET: shortSecret })).toThrow(
      expect.objectContaining({ message: expect.not.stringContaining(shortSecret) }),
    );
  });

  it("development and test start without a cron secret (the route answers 503)", () => {
    expect(() => readEnv(valid)).not.toThrow();
    expect(() => readEnv({ ...valid, NODE_ENV: "test", CRON_SECRET: "short" })).not.toThrow();
  });

  it("refuses NEXT_PUBLIC_CRON_SECRET: it would ship in the browser bundle", () => {
    expect(() => readEnv({ ...valid, NEXT_PUBLIC_CRON_SECRET: CRON_SECRET })).toThrow(/NEXT_PUBLIC_CRON_SECRET/);
  });

  it("the startup check exits a production server without a cron secret, naming the variable", () => {
    for (const [name, value] of Object.entries({ ...production, CRON_SECRET: "", NEXT_PHASE: "" })) {
      vi.stubEnv(name, value);
    }
    const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      assertEnvOrExit();
      expect(log).toHaveBeenCalledWith(expect.stringMatching(/CRON_SECRET: is required in production/));
      expect(exit).toHaveBeenCalledWith(1);
    } finally {
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
    }
  });
});
