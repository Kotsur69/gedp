import { afterEach, describe, expect, it, vi } from "vitest";
import type { SmtpConfig } from "@/env";
import {
  createDevMailer,
  createMailerFromEnv,
  createSmtpMailer,
  createStubMailer,
  describeMailError,
  DEV_OUTBOX_LIMIT,
  MAIL_SEND_TIMEOUT_MS,
  MailConfigError,
  MailRejectedError,
  MailTimeoutError,
  readAppUrl,
  smtpTransportOptions,
  type MailMessage,
  type SmtpTransporter,
  type SmtpTransportFactory,
} from "./mailer";

// nodemailer itself is replaced by a fake transporter in every test: nothing opens a socket.
const createTransportMock = vi.hoisted(() => vi.fn());
vi.mock("nodemailer", () => ({ default: { createTransport: createTransportMock } }));

const MESSAGE: MailMessage = { to: "p1@example.com", subject: "GEDP 2027: test", text: "Body" };
const quiet = () => undefined;

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => {
      throw new Error("expected a rejection");
    },
    (error: unknown) => error,
  );
}

describe("[WF-07] dev transport - nothing leaves the machine", () => {
  it("keeps the message in the outbox and logs recipient and subject, never the body", async () => {
    const lines: string[] = [];
    const mailer = createDevMailer((line) => lines.push(line));
    await mailer.send({ ...MESSAGE, text: "Comment: secret return reason" });
    expect(mailer.outbox()).toEqual([{ ...MESSAGE, text: "Comment: secret return reason" }]);
    expect(lines).toEqual(['[mail:dev] to=p1@example.com subject="GEDP 2027: test"']);
    mailer.clear();
    expect(mailer.outbox()).toEqual([]);
  });

  it("the outbox is a copy and keeps only the most recent messages", async () => {
    const mailer = createDevMailer(quiet);
    for (let i = 0; i < DEV_OUTBOX_LIMIT + 5; i++) await mailer.send({ ...MESSAGE, subject: `n${i}` });
    const outbox = mailer.outbox();
    expect(outbox).toHaveLength(DEV_OUTBOX_LIMIT);
    expect(outbox[0]?.subject).toBe("n5");
    (outbox as MailMessage[]).pop();
    expect(mailer.outbox()).toHaveLength(DEV_OUTBOX_LIMIT);
  });

  it("refuses a subject with a line break, a bad address and extra fields", async () => {
    const mailer = createDevMailer(quiet);
    const bad: unknown[] = [
      { ...MESSAGE, subject: "Hi\r\nBcc: someone@example.com" },
      { ...MESSAGE, to: "not-an-address" },
      { ...MESSAGE, to: "a@example.com, b@example.com" },
      { ...MESSAGE, text: "" },
      { ...MESSAGE, cc: "x@example.com" },
    ];
    for (const message of bad) {
      expect(await rejection(mailer.send(message as MailMessage))).toBeInstanceOf(MailConfigError);
    }
    expect(mailer.outbox()).toEqual([]);
  });
});

describe("[WF-07] transport selection by environment (Q-01)", () => {
  it("defaults to dev only when NODE_ENV says development or test", () => {
    expect(createMailerFromEnv({ NODE_ENV: "test" }).transport).toBe("dev");
    expect(createMailerFromEnv({ NODE_ENV: "development", MAIL_TRANSPORT: " dev " }).transport).toBe("dev");
  });

  it("anywhere else an unset MAIL_TRANSPORT is a configuration error, not a silent dev outbox", () => {
    for (const NODE_ENV of ["production", "staging", undefined]) {
      expect(() => createMailerFromEnv({ NODE_ENV })).toThrow(MailConfigError);
    }
  });

  it("the dev outbox is refused in production even when asked for", () => {
    expect(() => createMailerFromEnv({ NODE_ENV: "production", MAIL_TRANSPORT: "dev" })).toThrow(/not allowed in production/);
  });

  it("E2E runs on synthetic data may keep the dev outbox under next start, only with the explicit opt-in", () => {
    const e2e = { NODE_ENV: "production", MAIL_TRANSPORT: "dev" };
    expect(createMailerFromEnv({ ...e2e, MAIL_DEV_ALLOW_IN_PRODUCTION: "true" }).transport).toBe("dev");
    expect(() => createMailerFromEnv({ ...e2e, MAIL_DEV_ALLOW_IN_PRODUCTION: "yes" })).toThrow(/not allowed in production/);
  });

  it("an unknown transport fails loudly", () => {
    expect(() => createMailerFromEnv({ MAIL_TRANSPORT: "sendgrid" })).toThrow(/must be one of dev, smtp, graph/);
  });

  it("graph is a stub that refuses to send until Q-01 is decided", async () => {
    const mailer = createMailerFromEnv({ NODE_ENV: "production", MAIL_TRANSPORT: "graph" });
    expect(mailer.transport).toBe("graph");
    const error = await rejection(mailer.send(MESSAGE));
    expect(error).toBeInstanceOf(MailConfigError);
    expect(String(error)).toContain("Q-01");
    expect(await rejection(createStubMailer("graph").send({ ...MESSAGE, to: "bad" }))).toBeInstanceOf(MailConfigError);
  });
});

// Synthetic values only; the password is a marker so the tests can prove it never leaks.
const PASSWORD = "abcdwxyzabcdwxyz";
const SMTP_ENV = {
  NODE_ENV: "production",
  MAIL_TRANSPORT: "smtp",
  SMTP_USER: "gedp.notifications@example.com",
  SMTP_PASSWORD: PASSWORD,
  MAIL_FROM: "GEDP <gedp.notifications@example.com>",
};
const CONFIG: SmtpConfig = {
  host: "smtp.gmail.com",
  port: 465,
  secure: true,
  user: "gedp.notifications@example.com",
  password: PASSWORD,
  from: { name: "GEDP", address: "gedp.notifications@example.com" },
};

function fakeTransporter(sendMail: SmtpTransporter["sendMail"]) {
  const transporter = { sendMail: vi.fn(sendMail), close: vi.fn() };
  const factory = vi.fn<SmtpTransportFactory>(() => transporter);
  return { transporter, factory };
}
const accepted = async (mail: { to: string }) => ({ accepted: [mail.to], rejected: [] });

describe("[WF-07] smtp transport (D17: Gmail)", () => {
  afterEach(() => createTransportMock.mockReset());

  it("MAIL_TRANSPORT=smtp builds ONE pooled nodemailer transporter from the environment", async () => {
    const { transporter } = fakeTransporter(accepted);
    createTransportMock.mockReturnValue(transporter);
    const mailer = createMailerFromEnv(SMTP_ENV);
    expect(mailer.transport).toBe("smtp");
    expect(createTransportMock).toHaveBeenCalledTimes(1);
    expect(createTransportMock).toHaveBeenCalledWith(
      expect.objectContaining({
        pool: true,
        host: "smtp.gmail.com",
        port: 465,
        secure: true,
        auth: { user: "gedp.notifications@example.com", pass: PASSWORD },
      }),
    );
    await mailer.send(MESSAGE);
    await mailer.send({ ...MESSAGE, to: "p2@example.com" });
    expect(createTransportMock).toHaveBeenCalledTimes(1);
    expect(transporter.sendMail).toHaveBeenCalledTimes(2);
  });

  it("sends exactly the validated plain-text message from MAIL_FROM", async () => {
    const { transporter, factory } = fakeTransporter(accepted);
    await createSmtpMailer(CONFIG, factory).send(MESSAGE);
    expect(transporter.sendMail).toHaveBeenCalledWith({
      from: { name: "GEDP", address: "gedp.notifications@example.com" },
      to: "p1@example.com",
      subject: "GEDP 2027: test",
      text: "Body",
    });
  });

  it("refuses a malformed message before it reaches the server", async () => {
    const { transporter, factory } = fakeTransporter(accepted);
    const mailer = createSmtpMailer(CONFIG, factory);
    const error = await rejection(mailer.send({ ...MESSAGE, subject: "Hi\r\nBcc: x@example.com" }));
    expect(error).toBeInstanceOf(MailConfigError);
    expect(transporter.sendMail).not.toHaveBeenCalled();
  });

  it("is TLS only: implicit TLS on 465, STARTTLS required on any other port", () => {
    expect(smtpTransportOptions(CONFIG)).toMatchObject({ secure: true, requireTLS: false });
    expect(smtpTransportOptions({ ...CONFIG, port: 587, secure: false })).toMatchObject({
      port: 587,
      secure: false,
      requireTLS: true,
    });
  });

  it("always verifies the server certificate, TLS 1.2 or newer", () => {
    expect(smtpTransportOptions(CONFIG).tls).toEqual({ rejectUnauthorized: true, minVersion: "TLSv1.2" });
  });

  it("never lets nodemailer read files or URLs, nor log the SMTP dialogue", () => {
    expect(smtpTransportOptions(CONFIG)).toMatchObject({
      disableFileAccess: true,
      disableUrlAccess: true,
      logger: false,
      debug: false,
    });
  });

  it("bounds every socket phase by the send timeout", () => {
    expect(smtpTransportOptions(CONFIG)).toMatchObject({
      connectionTimeout: MAIL_SEND_TIMEOUT_MS,
      greetingTimeout: MAIL_SEND_TIMEOUT_MS,
      socketTimeout: MAIL_SEND_TIMEOUT_MS,
    });
    expect(smtpTransportOptions(CONFIG, 50)).toMatchObject({ socketTimeout: 50 });
  });

  it("a send that hangs (e.g. queued behind a stuck pool) rejects with MailTimeoutError", async () => {
    vi.useFakeTimers();
    try {
      const { factory } = fakeTransporter(() => new Promise(() => undefined));
      const pending = rejection(createSmtpMailer(CONFIG, factory, 1_000).send(MESSAGE));
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await pending).toBeInstanceOf(MailTimeoutError);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a recipient the server rejects is a failed send", async () => {
    const { factory } = fakeTransporter(async (mail) => ({ accepted: [], rejected: [mail.to] }));
    expect(await rejection(createSmtpMailer(CONFIG, factory).send(MESSAGE))).toBeInstanceOf(MailRejectedError);
  });

  it("passes the transport error on, and describeMailError keeps only its name and code", async () => {
    const authError = Object.assign(new Error(`535 Username and Password not accepted for ${CONFIG.user}`), {
      code: "EAUTH",
    });
    const { factory } = fakeTransporter(async () => {
      throw authError;
    });
    const error = await rejection(createSmtpMailer(CONFIG, factory).send(MESSAGE));
    expect(error).toBe(authError);
    expect(describeMailError(error)).toBe("Error (EAUTH)");
  });

  it("close() closes the pool", () => {
    const { transporter, factory } = fakeTransporter(accepted);
    createSmtpMailer(CONFIG, factory).close();
    expect(transporter.close).toHaveBeenCalledTimes(1);
  });

  it("missing settings are a MailConfigError naming the variables, never their values", () => {
    const error = (() => {
      try {
        createMailerFromEnv({ ...SMTP_ENV, SMTP_USER: "", MAIL_FROM: undefined });
      } catch (caught: unknown) {
        return caught;
      }
    })();
    expect(error).toBeInstanceOf(MailConfigError);
    expect(String(error)).toMatch(/SMTP_USER[\s\S]*MAIL_FROM/);
    expect(String(error)).not.toContain(PASSWORD);
    expect(createTransportMock).not.toHaveBeenCalled();
  });
});

describe("[WF-07] readAppUrl - base of the link in the mail", () => {
  it("uses GEDP_APP_URL without a trailing slash", () => {
    expect(readAppUrl({ GEDP_APP_URL: "https://gedp.example.com/" })).toBe("https://gedp.example.com");
    expect(readAppUrl({ GEDP_APP_URL: "https://gedp.example.com/app" })).toBe("https://gedp.example.com/app");
    expect(readAppUrl({ GEDP_APP_URL: "http://localhost:3000" })).toBe("http://localhost:3000");
  });

  it("falls back to the local dev server in development and test only", () => {
    expect(readAppUrl({ NODE_ENV: "development" })).toBe("http://localhost:3000");
    expect(readAppUrl({ NODE_ENV: "test" })).toBe("http://localhost:3000");
    expect(() => readAppUrl({ NODE_ENV: "production" })).toThrow(MailConfigError);
    expect(() => readAppUrl({})).toThrow(MailConfigError);
  });

  it("refuses plain http on a real host, other schemes, relative values, query strings and credentials", () => {
    const bad = [
      "http://gedp.example.com",
      "javascript:alert(1)",
      "/goal-centre",
      "https://gedp.example.com/?a=1",
      "https://gedp.example.com/#x",
      "https://user:secret@gedp.example.com",
    ];
    for (const value of bad) expect(() => readAppUrl({ GEDP_APP_URL: value })).toThrow(MailConfigError);
  });
});
