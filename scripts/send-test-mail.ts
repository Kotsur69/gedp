// Sends ONE test e-mail through the SMTP transport, to check the Gmail (or other SMTP) setup.
//
//   npm run mail:test -- <recipient address>
//
// Reads SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASSWORD and MAIL_FROM from the environment, or
// from .env when SMTP_USER is not already set. Uses the SMTP settings whatever MAIL_TRANSPORT
// says, so the setup can be checked before the app is switched over. Prints the outcome only:
// never the password, and on failure only the error name and code (e.g. EAUTH = wrong user or
// app password, ETIMEDOUT / ECONNECTION = host, port or firewall).
//
// Runs with the react-server condition (see package.json) so `server-only` imports resolve.
import { existsSync } from "node:fs";
import path from "node:path";
import {
  createSmtpMailer,
  describeMailError,
  MailConfigError,
  readSmtpMailConfig,
  type SmtpMailer,
} from "@/server/mail/mailer";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const EXIT_FAILURE = 1;

function fail(message: string): never {
  console.error(message);
  process.exit(EXIT_FAILURE);
}

// Same convention as scripts/create-test-logins.ts: .env is read only when the variable is not set.
function loadEnv(): void {
  const envFile = path.join(REPO_ROOT, ".env");
  if (process.env.SMTP_USER || !existsSync(envFile)) return;
  try {
    process.loadEnvFile(envFile);
  } catch (error: unknown) {
    fail(`Could not read .env: ${describeMailError(error)} (quote values that contain "#")`);
  }
}

function createMailer(): SmtpMailer {
  try {
    const config = readSmtpMailConfig(process.env);
    console.info(`Sending a test mail via ${config.host}:${config.port} (${config.secure ? "TLS" : "STARTTLS"})...`);
    return createSmtpMailer(config);
  } catch (error: unknown) {
    fail(error instanceof MailConfigError ? error.message : describeMailError(error));
  }
}

async function main(): Promise<void> {
  const to = process.argv[2]?.trim();
  if (!to) fail("Usage: npm run mail:test -- <recipient address>");
  loadEnv();
  const mailer = createMailer();
  try {
    await mailer.send({
      to,
      subject: "GEDP: test e-mail / wiadomość testowa",
      text: [
        "To jest wiadomość testowa z GEDP. Konfiguracja SMTP działa.",
        "",
        "This is a test e-mail from GEDP. The SMTP setup works.",
        "",
        `Sent at / wysłano: ${new Date().toISOString()}`,
      ].join("\n"),
    });
    console.info("Sent. Check the recipient's inbox (and spam folder).");
  } catch (error: unknown) {
    console.error(`Not sent: ${describeMailError(error)}`);
    process.exitCode = EXIT_FAILURE;
  } finally {
    // The pool would otherwise keep the process alive until its idle timeout.
    mailer.close();
  }
}

main().catch((error: unknown) => fail(`Not sent: ${describeMailError(error)}`));
