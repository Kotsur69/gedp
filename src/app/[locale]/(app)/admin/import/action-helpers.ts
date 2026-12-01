import "server-only";
import { z } from "zod";
import { ImportBlockedError, ImportStaleError } from "@/server/import/pipeline";
import { ImportFileError, MAX_IMPORT_FILE_BYTES, type ImportFileErrorCode } from "@/server/import/table";
import { isAccessError } from "@/server/permissions";

// Shared by the Server Actions of both import tabs (structure: actions.ts, goals and documents:
// goals-actions.ts). Kept out of the "use server" files, which may only export async functions.

const ALLOWED_EXTENSION = /\.(xlsx|csv)$/i;

export const fileSchema = z
  .instanceof(File, { message: "NO_FILE" })
  .refine((file) => file.size > 0, "NO_FILE")
  .refine((file) => file.size <= MAX_IMPORT_FILE_BYTES, "FILE_TOO_LARGE")
  .refine((file) => ALLOWED_EXTENSION.test(file.name), "UNSUPPORTED_FORMAT");

export const fingerprintSchema = z.string().regex(/^[0-9a-f]{64}$/, "INVALID_REQUEST");

export type ImportActionErrorCode =
  | ImportFileErrorCode
  | "NO_FILE"
  | "INVALID_REQUEST"
  | "FORBIDDEN"
  | "STALE"
  | "BLOCKED"
  | "FAILED";

const VALIDATION_CODES: readonly ImportActionErrorCode[] = ["NO_FILE", "FILE_TOO_LARGE", "UNSUPPORTED_FORMAT"];

export function validationCode(error: z.ZodError): ImportActionErrorCode {
  const message = error.issues[0]?.message;
  return VALIDATION_CODES.find((code) => code === message) ?? "INVALID_REQUEST";
}

/** Maps the errors the pipeline is expected to throw; anything else is logged and reported as FAILED. */
export function failureCode(error: unknown, step: string): ImportActionErrorCode {
  if (isAccessError(error)) return "FORBIDDEN";
  if (error instanceof ImportFileError) return error.code;
  if (error instanceof ImportStaleError) return "STALE";
  if (error instanceof ImportBlockedError) return "BLOCKED";
  console.error(`[import] ${step} failed`, error);
  return "FAILED";
}

export async function readFile(file: File) {
  return { fileName: file.name, bytes: new Uint8Array(await file.arrayBuffer()) };
}
