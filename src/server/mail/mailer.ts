import "server-only";
import nodemailer from "nodemailer";
import type SMTPPool from "nodemailer/lib/smtp-pool";
import { z } from "zod";
import { readSmtpConfig, type SmtpConfig } from "@/env";

// Outgoing e-mail (WF-07). Every sender goes through the Mailer interface; the transport is picked
// from the environment:
//   MAIL_TRANSPORT=dev    - nothing leaves the machine: the message is kept in an in-memory outbox
//                           and one line is logged (default when NODE_ENV is development or
//                           test; refused in production)
//   MAIL_TRANSPORT=smtp   - any SMTP server, configured by SMTP_HOST / SMTP_PORT / SMTP_USER /
//                           SMTP_PASSWORD / MAIL_FROM (D17: Gmail with an app password for now)
//   MAIL_TRANSPORT=graph  - Microsoft Graph placeholder, not built yet (Q-01): every send fails
// Anywhere else an unset MAIL_TRANSPORT is a misconfiguration and every send fails loudly
// (callers log it), so mail is never silently dropped and never silently routed to the dev outbox.

export const MAIL_TRANSPORTS = ["dev", "smtp", "graph"] as const;
export type MailTransportName = (typeof MAIL_TRANSPORTS)[number];

const MAX_SUBJECT_LENGTH = 300;
const MAX_TEXT_LENGTH = 20_000;
/** The dev outbox keeps the most recent messages only, so a long dev session cannot grow it forever. */
export const DEV_OUTBOX_LIMIT = 200;

/** Plain-text message. Subject has no line breaks (header injection), recipient is one address. */
export const mailMessageSchema = z
  .object({
    to: z.email(),
    subject: z
      .string()
      .min(1)
      .max(MAX_SUBJECT_LENGTH)
      .refine((subject) => !/[\r\n]/.test(subject), "subject must be a single line"),
    text: z.string().min(1).max(MAX_TEXT_LENGTH),
  })
  .strict();

export type MailMessage = z.infer<typeof mailMessageSchema>;

export interface Mailer {
  readonly transport: MailTransportName;
  /** Resolves once the transport accepted the message; rejects with the reason otherwise. */
  send(message: MailMessage): Promise<void>;
}

export interface DevMailer extends Mailer {
  readonly transport: "dev";
  /** Messages "sent" so far, oldest first (a copy). */
  outbox(): readonly MailMessage[];
  clear(): void;
}

export class MailConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MailConfigError";
  }
}

/** Throws on a malformed message, so every transport refuses the same things. */
export function parseMailMessage(message: unknown): MailMessage {
  const parsed = mailMessageSchema.safeParse(message);
  if (!parsed.success) {
    const field = parsed.error.issues[0]?.path.join(".") || "message";
    throw new MailConfigError(`invalid mail message: ${field}`);
  }
  return parsed.data;
}

export function createDevMailer(log: (line: string) => void = console.info): DevMailer {
  let sent: MailMessage[] = [];
  return {
    transport: "dev",
    async send(message) {
      const valid = parseMailMessage(message);
      sent = [...sent, valid].slice(-DEV_OUTBOX_LIMIT);
      // Recipient and subject only: the body may carry a return comment.
      log(`[mail:dev] to=${valid.to} subject="${valid.subject}"`);
    },
    outbox: () => [...sent],
    clear() {
      sent = [];
    },
  };
}

/** Microsoft Graph placeholder until Q-01 is decided: every send fails, and callers log it. */
export function createStubMailer(transport: "graph"): Mailer {
  return {
    transport,
    async send(message) {
      parseMailMessage(message);
      throw new MailConfigError(`MAIL_TRANSPORT=${transport} is not implemented yet (Q-01)`);
    },
  };
}

/** Upper bound for one send, so a hanging transport cannot hold the user's request open. */
export const MAIL_SEND_TIMEOUT_MS = 15_000;

export class MailTimeoutError extends Error {
  constructor(ms: number) {
    super(`mail send timed out after ${ms} ms`);
    this.name = "MailTimeoutError";
  }
}

/** The SMTP server answered but refused the recipient. Carries no address. */
export class MailRejectedError extends Error {
  constructor() {
    super("the mail server rejected the recipient");
    this.name = "MailRejectedError";
  }
}

export async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new MailTimeoutError(ms)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Name and code only (e.g. "Error (EAUTH)"): a raw database or SMTP error may echo addresses,
 * the comment or the server's reply to the login.
 */
export function describeMailError(error: unknown): string {
  if (error instanceof MailConfigError || error instanceof MailTimeoutError || error instanceof MailRejectedError) {
    return `${error.name}: ${error.message}`;
  }
  const name = error instanceof Error ? error.name : typeof error;
  const code = typeof error === "object" && error !== null && "code" in error ? String(error.code) : "-";
  return `${name} (${code})`;
}

/** The part of a nodemailer transporter the SMTP mailer uses; tests pass a fake. */
export interface SmtpTransporter {
  sendMail(mail: {
    from: SmtpConfig["from"];
    to: string;
    subject: string;
    text: string;
  }): Promise<Pick<SMTPPool.SentMessageInfo, "accepted" | "rejected">>;
  close(): void;
}

export type SmtpTransportFactory = (options: SMTPPool.Options) => SmtpTransporter;

export interface SmtpMailer extends Mailer {
  readonly transport: "smtp";
  /** Closes the pooled connections; a script must call it or the process stays up until they idle out. */
  close(): void;
}

const createNodemailerTransport: SmtpTransportFactory = (options) => nodemailer.createTransport(options);

/** nodemailer options for one pooled, TLS-only connection set. Exported for the tests. */
export function smtpTransportOptions(config: SmtpConfig, timeoutMs: number = MAIL_SEND_TIMEOUT_MS): SMTPPool.Options {
  return {
    pool: true,
    host: config.host,
    port: config.port,
    secure: config.secure,
    // Off port 465: refuse to send the password unless STARTTLS succeeds.
    requireTLS: !config.secure,
    auth: { user: config.user, pass: config.password },
    // Explicit, so a stray NODE_TLS_REJECT_UNAUTHORIZED=0 cannot hand the password to a MITM.
    tls: { rejectUnauthorized: true, minVersion: "TLSv1.2" },
    connectionTimeout: timeoutMs,
    greetingTimeout: timeoutMs,
    socketTimeout: timeoutMs,
    // Only plain text from parseMailMessage is sent; never let the library read files or URLs.
    disableFileAccess: true,
    disableUrlAccess: true,
    // nodemailer's own logging would print the SMTP dialogue, including addresses.
    logger: false,
    debug: false,
  };
}

export function createSmtpMailer(
  config: SmtpConfig,
  createTransport: SmtpTransportFactory = createNodemailerTransport,
  timeoutMs: number = MAIL_SEND_TIMEOUT_MS,
): SmtpMailer {
  // One pooled transporter per mailer (and one mailer per process, see getMailer).
  const transporter = createTransport(smtpTransportOptions(config, timeoutMs));
  return {
    transport: "smtp",
    async send(message) {
      const valid = parseMailMessage(message);
      // A timeout abandons the wait, not the send: a pooled send may still finish later, so a
      // "failed" log can rarely mean a delivered mail. There is no retry, hence no duplicates.
      const info = await withTimeout(
        transporter.sendMail({ from: config.from, to: valid.to, subject: valid.subject, text: valid.text }),
        timeoutMs,
      );
      if (info.rejected.length > 0 || info.accepted.length === 0) throw new MailRejectedError();
    },
    close: () => transporter.close(),
  };
}

/** SMTP settings as a MailConfigError (variable names only, never values). */
export function readSmtpMailConfig(env: Env): SmtpConfig {
  try {
    return readSmtpConfig(env);
  } catch (error: unknown) {
    throw new MailConfigError(error instanceof Error ? error.message : "invalid SMTP configuration");
  }
}

type Env = Readonly<Record<string, string | undefined>>;

/** Defaults that keep mail on the machine apply only where NODE_ENV says so explicitly (opt-in). */
const LOCAL_NODE_ENVS: ReadonlySet<string> = new Set(["development", "test"]);
const isLocalEnv = (env: Env): boolean => LOCAL_NODE_ENVS.has(env.NODE_ENV ?? "");

export function createMailerFromEnv(env: Env): Mailer {
  const raw = env.MAIL_TRANSPORT?.trim();
  if (!raw) {
    if (!isLocalEnv(env)) throw new MailConfigError("MAIL_TRANSPORT is not set");
    return createDevMailer();
  }
  if (!(MAIL_TRANSPORTS as readonly string[]).includes(raw)) {
    throw new MailConfigError(`MAIL_TRANSPORT must be one of ${MAIL_TRANSPORTS.join(", ")}`);
  }
  const transport = raw as MailTransportName;
  if (transport === "smtp") return createSmtpMailer(readSmtpMailConfig(env));
  if (transport === "graph") return createStubMailer(transport);
  // In production the dev outbox would swallow every mail and log real addresses.
  if (env.NODE_ENV === "production") throw new MailConfigError("MAIL_TRANSPORT=dev is not allowed in production");
  return createDevMailer();
}

// One mailer per server process (survives dev hot reloads, so the dev outbox does too).
const globalForMail = globalThis as unknown as { gedpMailer?: Mailer };

/** The process-wide mailer. Throws MailConfigError on a bad configuration. */
export function getMailer(): Mailer {
  if (globalForMail.gedpMailer) return globalForMail.gedpMailer;
  const mailer = createMailerFromEnv(process.env);
  globalForMail.gedpMailer = mailer;
  return mailer;
}

const DEV_APP_URL = "http://localhost:3000";
const LOCAL_HOSTS: ReadonlySet<string> = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Base URL for links in e-mails (GEDP_APP_URL), without a trailing slash. https only, except http
 * on localhost; no credentials, query or fragment. Unset falls back to the local dev server only in
 * development and test.
 */
export function readAppUrl(env: Env): string {
  const raw = env.GEDP_APP_URL?.trim();
  if (!raw) {
    if (!isLocalEnv(env)) throw new MailConfigError("GEDP_APP_URL is not set");
    return DEV_APP_URL;
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new MailConfigError("GEDP_APP_URL must be an absolute URL");
  }
  // Every mail would carry them.
  if (url.username || url.password) throw new MailConfigError("GEDP_APP_URL must not contain credentials");
  const isLocalHttp = url.protocol === "http:" && LOCAL_HOSTS.has(url.hostname);
  if (url.protocol !== "https:" && !isLocalHttp) {
    throw new MailConfigError(`GEDP_APP_URL must use https, got "${url.protocol}"`);
  }
  if (url.search || url.hash) throw new MailConfigError("GEDP_APP_URL must not have a query or fragment");
  return url.href.replace(/\/+$/, "");
}
