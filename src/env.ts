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

// --- Mail transport and link base (WF-07, v2-10): checked at startup, not at the first send ---

export const MAIL_TRANSPORTS = ["dev", "smtp", "graph"] as const;
export type MailTransportName = (typeof MAIL_TRANSPORTS)[number];
/**
 * Opt-in for the in-memory dev outbox under `next start` (E2E runs and CI on synthetic data only,
 * like AUTH_DEV_LOGIN_ALLOW_IN_PRODUCTION). A real deployment must never set it: mail would vanish.
 */
export const MAIL_DEV_ALLOW_IN_PRODUCTION = "MAIL_DEV_ALLOW_IN_PRODUCTION";
const LOCAL_URL_HOSTS: ReadonlySet<string> = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** The transport named by MAIL_TRANSPORT, or a problem naming the variable. Unset is null. */
const isMailTransport = (value: string): value is MailTransportName =>
  (MAIL_TRANSPORTS as readonly string[]).includes(value);

export function parseMailTransport(source: Source): { transport: MailTransportName | null } | { problem: string } {
  const raw = trimmed(source, "MAIL_TRANSPORT");
  if (!raw) return { transport: null };
  if (!isMailTransport(raw)) return { problem: `MAIL_TRANSPORT must be one of ${MAIL_TRANSPORTS.join(", ")}` };
  return { transport: raw };
}

/** The dev outbox is refused in production unless the E2E/CI opt-in is set. */
export function isDevMailAllowedInProduction(source: Source): boolean {
  return trimmed(source, MAIL_DEV_ALLOW_IN_PRODUCTION) === "true";
}

/**
 * GEDP_APP_URL without a trailing slash, or a problem naming the variable. https only, except http
 * on localhost; no credentials, query or fragment (every mail would carry them). Unset is null.
 */
export function parseAppUrl(source: Source): { url: string | null } | { problem: string } {
  const raw = trimmed(source, "GEDP_APP_URL");
  if (!raw) return { url: null };
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { problem: "GEDP_APP_URL must be an absolute URL" };
  }
  if (url.username || url.password) return { problem: "GEDP_APP_URL must not contain credentials" };
  const isLocalHttp = url.protocol === "http:" && LOCAL_URL_HOSTS.has(url.hostname);
  if (url.protocol !== "https:" && !isLocalHttp) {
    return { problem: `GEDP_APP_URL must use https, got "${url.protocol}"` };
  }
  if (url.search || url.hash) return { problem: "GEDP_APP_URL must not have a query or fragment" };
  return { url: url.href.replace(/\/+$/, "") };
}

/**
 * Every workflow action queues a mail, so production must be able to send one: a transport that
 * delivers (smtp; dev only with the E2E opt-in; graph is still a stub, Q-01), complete SMTP
 * settings, and a link base. Names only, never values.
 */
function productionMailProblems(source: Source): string[] {
  // Public demo mode never sends outgoing SMTP mail (outbox enqueue is a no-op).
  if (trimmed(source, "DEMO_MODE") === "true") return [];
  const problems: string[] = [];
  const transport = parseMailTransport(source);
  if ("problem" in transport) {
    problems.push(transport.problem);
  } else if (transport.transport === null) {
    problems.push("MAIL_TRANSPORT: is required in production (smtp)");
  } else if (transport.transport === "graph") {
    problems.push("MAIL_TRANSPORT: graph is not implemented yet (Q-01); use smtp");
  } else if (transport.transport === "dev" && !isDevMailAllowedInProduction(source)) {
    problems.push(`MAIL_TRANSPORT: dev is refused in production (set ${MAIL_DEV_ALLOW_IN_PRODUCTION}=true for E2E only)`);
  } else if (transport.transport === "smtp") {
    problems.push(...smtpConfigProblems(source));
  }
  const appUrl = parseAppUrl(source);
  if ("problem" in appUrl) problems.push(appUrl.problem);
  else if (appUrl.url === null) problems.push("GEDP_APP_URL: is required in production (base of the links in mails)");
  else if (LOCAL_URL_HOSTS.has(new URL(appUrl.url).hostname) && !isDevMailAllowedInProduction(source)) {
    // Every mail would link to the recipient's own machine.
    problems.push("GEDP_APP_URL: must not point to localhost in production");
  }
  return problems;
}

// --- Cron routes (v2-10a): bearer secret of /api/cron/* (src/server/cron-auth.ts) ---

export const CRON_SECRET_VARIABLE = "CRON_SECRET";
// Sent verbatim in an Authorization header (Vercel does that itself): visible ASCII only, no spaces,
// because HTTP strips surrounding whitespace and the comparison would never match.
const HEADER_SAFE_TOKEN = /^[\x21-\x7e]+$/;
// A random base64 secret of 32 bytes has about 30 distinct characters; "aaaa...a" or a repeated
// word has a handful. The route is public and has no rate limit, so a guessable secret is the hole.
const MIN_CRON_SECRET_DISTINCT_CHARACTERS = 10;

/**
 * Anyone holding the secret can trigger the cron routes from the internet, so production needs a
 * long random one (e.g. `openssl rand -base64 32`). Names only, never the value.
 */
function productionCronProblems(source: Source): string[] {
  const secret = source[CRON_SECRET_VARIABLE] ?? "";
  if (secret.trim() === "") {
    return [`${CRON_SECRET_VARIABLE}: is required in production (bearer token of the /api/cron routes)`];
  }
  const problems: string[] = [];
  if (secret.length < MIN_PRODUCTION_SECRET_LENGTH) {
    problems.push(`${CRON_SECRET_VARIABLE}: must be at least ${MIN_PRODUCTION_SECRET_LENGTH} characters in production`);
  }
  if (!HEADER_SAFE_TOKEN.test(secret)) {
    problems.push(`${CRON_SECRET_VARIABLE}: must be visible ASCII without spaces (e.g. openssl rand -base64 32)`);
  }
  if (new Set(secret).size < MIN_CRON_SECRET_DISTINCT_CHARACTERS) {
    problems.push(`${CRON_SECRET_VARIABLE}: looks guessable; generate a random one (openssl rand -base64 32)`);
  }
  return problems;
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
    problems.push(...productionCronProblems(source));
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
