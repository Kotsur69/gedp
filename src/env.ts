// Validated environment, loaded at startup (src/instrumentation.ts) so a missing or malformed
// variable stops the server before it serves a request. Per-feature knobs (auth switches,
// header links) keep their own readers; this file owns the variables the app cannot run without.
// No `server-only`: instrumentation and unit tests load it directly.
import { z } from "zod";

const BUILD_PHASE = "phase-production-build";
// `npx auth secret` produces 32 random bytes; anyone holding the secret can mint any session.
const MIN_PRODUCTION_SECRET_LENGTH = 32;
// A NEXT_PUBLIC_ variable is inlined into the browser bundle, so it must never carry these.
const SECRET_NAME =
  /SECRET|PASSWORD|TOKEN|PRIVATE|CREDENTIAL|SERVICE_ROLE|_KEY$|API_?KEY|DATABASE_URL|CONNECTION_STRING/i;
/**
 * Least-privilege role the running app connects as (SEC-03): DML only, audit_log append-only,
 * subject to RLS. Created by migration 20261109080000_audit_log_append_only, which hardcodes the
 * name - change both together. Migrations use the owner (MIGRATE_DATABASE_URL, prisma.config.ts).
 */
export const APP_DB_ROLE = "gedp_app";
const POSTGRES_PROTOCOLS = new Set(["postgres:", "postgresql:"]);
// Supabase's pooler (Supavisor) takes the user as "<role>.<project-ref>"; refs are 20 lowercase
// alphanumerics. Only that exact suffix is stripped, so "gedp_app.x" is not mistaken for gedp_app.
const SUPAVISOR_TENANT_SUFFIX = /\.[a-z0-9]{20}$/;
// Every other query parameter is refused in production: pg honours host, hostaddr, options, user ...,
// which could point the app at another server or session setup behind this check.
const ALLOWED_DATABASE_URL_PARAMS = new Set(["schema", "sslmode", "sslrootcert", "uselibpqcompat", "connect_timeout"]);
// The owner URL lives in .env.migrate (read by prisma.config.ts only); the running app must not hold it.
const OWNER_URL_VARIABLE = "MIGRATE_DATABASE_URL";

const serverSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  DATABASE_URL: z.string().min(1, "is required (PostgreSQL connection string)"),
  AUTH_SECRET: z.string().min(1, "is required (generate with: npx auth secret)"),
});

export type Env = z.infer<typeof serverSchema>;
type Source = Readonly<Record<string, string | undefined>>;

function publicSecretProblems(source: Source): string[] {
  return Object.keys(source)
    .filter((name) => name.startsWith("NEXT_PUBLIC_") && SECRET_NAME.test(name))
    .map((name) => `${name}: server-only secrets must not use the NEXT_PUBLIC_ prefix`);
}

/**
 * The role named by a URL's (still percent-encoded) user part, or null when it names none.
 * A Supabase pooler suffix ".<project-ref>" is dropped. Throws URIError on malformed percent-encoding.
 */
function roleFromUser(encodedUser: string): string | null {
  const role = decodeURIComponent(encodedUser).replace(SUPAVISOR_TENANT_SUFFIX, "");
  return role === "" ? null : role;
}

/** The role a connection URL logs in as; see roleFromUser. Throws on a malformed URL. */
export function databaseRole(connectionString: string): string | null {
  return roleFromUser(new URL(connectionString).username);
}

/**
 * In production the app must not hold owner rights: as the owner it could rewrite audit_log and
 * bypass RLS. Only the URL is checked (no connection at startup); the DB tests pin the role's rights.
 */
function productionDatabaseRoleProblem(connectionString: string): string | null {
  let url: URL;
  try {
    url = new URL(connectionString);
  } catch {
    return "DATABASE_URL: must be a postgresql:// URL";
  }
  if (!POSTGRES_PROTOCOLS.has(url.protocol)) return "DATABASE_URL: must be a postgresql:// URL";
  // pg would let ?user= (or PGUSER when the URL names no user) pick another role behind this check.
  if (url.searchParams.has("user")) return "DATABASE_URL: set the role in the user part of the URL, not ?user=";
  const unknownParams = [...url.searchParams.keys()].filter((key) => !ALLOWED_DATABASE_URL_PARAMS.has(key));
  if (unknownParams.length > 0) {
    return `DATABASE_URL: query parameters ${JSON.stringify(unknownParams)} are not allowed in production (allowed: ${[
      ...ALLOWED_DATABASE_URL_PARAMS,
    ].join(", ")})`;
  }
  let role: string | null;
  try {
    role = roleFromUser(url.username);
  } catch {
    return "DATABASE_URL: the user part is not valid percent-encoding";
  }
  if (role === APP_DB_ROLE) return null;
  return `DATABASE_URL: the app must connect as the least-privilege role "${APP_DB_ROLE}" in production, got ${
    role === null ? "no role" : JSON.stringify(role)
  } (migrations use ${OWNER_URL_VARIABLE})`;
}

/** Production problems with the database variables; empty when the app holds only gedp_app access. */
function productionDatabaseProblems(source: Source, databaseUrl: string): string[] {
  const problems: string[] = [];
  const roleProblem = productionDatabaseRoleProblem(databaseUrl);
  if (roleProblem) problems.push(roleProblem);
  if (source[OWNER_URL_VARIABLE]) {
    problems.push(
      `${OWNER_URL_VARIABLE}: the owner URL must not reach the running app; keep it in .env.migrate or the migration job's secrets`,
    );
  }
  return problems;
}

// --- Outgoing mail over SMTP (MAIL_TRANSPORT=smtp, D17: Gmail for now) ---

export const DEFAULT_SMTP_HOST = "smtp.gmail.com";
/** Implicit TLS from the first byte; any other port must upgrade with STARTTLS (requireTLS). */
export const SMTPS_PORT = 465;
const MAX_PORT = 65_535;
const HOSTNAME = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/i;
const LINE_BREAK = /[\r\n]/;
// "Display Name <address>" (name optionally in double quotes) or a bare address.
// No lazy group next to \s*: that backtracks quadratically on a long run of spaces. The name is trimmed.
const NAMED_ADDRESS = /^(?:"([^"]*)"\s*|([^"<>]*))<([^<>\s]+)>$/;
const SMTP_REQUIRED = ["SMTP_USER", "SMTP_PASSWORD", "MAIL_FROM"] as const;

export interface SmtpConfig {
  host: string;
  port: number;
  /** true on port 465 (implicit TLS); elsewhere the transport requires STARTTLS instead. */
  secure: boolean;
  user: string;
  password: string;
  from: { name: string; address: string };
}

function parseMailFrom(raw: string): SmtpConfig["from"] | null {
  if (LINE_BREAK.test(raw)) return null;
  const match = NAMED_ADDRESS.exec(raw);
  const name = (match ? (match[1] ?? match[2] ?? "") : "").trim();
  const address = match ? match[3] : raw;
  if (!address || !z.email().safeParse(address).success) return null;
  return { name, address };
}

function parseSmtpPort(raw: string): number | null {
  if (!raw) return SMTPS_PORT;
  if (!/^\d+$/.test(raw)) return null;
  const port = Number(raw);
  return port >= 1 && port <= MAX_PORT ? port : null;
}

const trimmed = (source: Source, name: string): string => source[name]?.trim() ?? "";

/**
 * Problems with the SMTP variables, naming the variable only: values (the password above all)
 * never appear in a message. Empty when readSmtpConfig would succeed.
 */
export function smtpConfigProblems(source: Source): string[] {
  const problems = SMTP_REQUIRED.filter((name) => trimmed(source, name) === "").map(
    (name) => `${name}: is required when MAIL_TRANSPORT=smtp`,
  );
  const host = trimmed(source, "SMTP_HOST");
  if (host && !HOSTNAME.test(host)) problems.push("SMTP_HOST: must be a host name");
  if (parseSmtpPort(trimmed(source, "SMTP_PORT")) === null) {
    problems.push(`SMTP_PORT: must be a port number (1-${MAX_PORT})`);
  }
  if (LINE_BREAK.test(trimmed(source, "SMTP_USER"))) problems.push("SMTP_USER: must be a single line");
  const from = trimmed(source, "MAIL_FROM");
  if (from && parseMailFrom(from) === null) {
    problems.push('MAIL_FROM: must be an address or "Display Name <address>"');
  }
  return problems;
}

/** SMTP settings from the environment. Throws one error listing every problem (names only). */
export function readSmtpConfig(source: Source): SmtpConfig {
  const problems = smtpConfigProblems(source);
  const port = parseSmtpPort(trimmed(source, "SMTP_PORT"));
  const from = parseMailFrom(trimmed(source, "MAIL_FROM"));
  // port/from null always added a problem; repeated only to narrow the types below.
  if (problems.length > 0 || port === null || from === null) throw invalidEnvironment(problems);
  return {
    host: trimmed(source, "SMTP_HOST") || DEFAULT_SMTP_HOST,
    port,
    secure: port === SMTPS_PORT,
    user: trimmed(source, "SMTP_USER"),
    password: trimmed(source, "SMTP_PASSWORD"),
    from,
  };
}

function productionMailProblems(source: Source): string[] {
  return source.MAIL_TRANSPORT?.trim() === "smtp" ? smtpConfigProblems(source) : [];
}

function invalidEnvironment(problems: readonly string[]): Error {
  return new Error(`Invalid environment:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
}

/**
 * Name-only check, safe without runtime secrets. next.config.ts runs it at build time too,
 * because that is when Next inlines NEXT_PUBLIC_ values into the shipped JavaScript.
 */
export function assertNoPublicSecrets(source: Source = process.env): void {
  const problems = publicSecretProblems(source);
  if (problems.length > 0) throw invalidEnvironment(problems);
}

/** Throws one error listing every problem. Pure: pass `process.env` or a fixture. */
export function readEnv(source: Source): Env {
  const problems = publicSecretProblems(source);

  const parsed = serverSchema.safeParse(source);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) problems.push(`${issue.path.join(".")}: ${issue.message}`);
  } else if (parsed.data.NODE_ENV === "production") {
    if (parsed.data.AUTH_SECRET.length < MIN_PRODUCTION_SECRET_LENGTH) {
      problems.push(`AUTH_SECRET: must be at least ${MIN_PRODUCTION_SECRET_LENGTH} characters in production`);
    }
    problems.push(...productionDatabaseProblems(source, parsed.data.DATABASE_URL));
    problems.push(...productionMailProblems(source));
  }

  // `!parsed.success` always added a problem; it is repeated only to narrow the type below.
  if (problems.length > 0 || !parsed.success) throw invalidEnvironment(problems);
  return parsed.data;
}

/**
 * `next build` runs without runtime secrets, so only the name check runs in that phase.
 * Assumes `next start` sets NODE_ENV=production (it does), which arms the production rules.
 */
export function validateEnvAtStartup(source: Source = process.env): Env | undefined {
  if (source.NEXT_PHASE === BUILD_PHASE) {
    assertNoPublicSecrets(source);
    return undefined;
  }
  return readEnv(source);
}
