import "server-only";
import { getMessages } from "next-intl/server";

// Readable names for the audit codes (entity "performance_goal", action "UPDATE_BY_HR"...). The
// codes are written by many services and new ones may appear before they get a translation, so an
// unknown code is shown as the raw code: the viewer never hides an entry because a label is missing.
// Looked up as own properties, so a code like "constructor" can never hit Object.prototype.

export interface ChangeLabels {
  entity: (code: string) => string;
  action: (code: string) => string;
}

const lookup =
  (dictionary: Readonly<Record<string, string>>) =>
  (code: string): string =>
    Object.hasOwn(dictionary, code) ? (dictionary[code] ?? code) : code;

export async function changeLabels(): Promise<ChangeLabels> {
  const { admin } = await getMessages();
  return { entity: lookup(admin.audit.entities), action: lookup(admin.audit.actions) };
}
