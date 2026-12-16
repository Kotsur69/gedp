"use server";

import { AuthError } from "next-auth";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { signIn } from "@/auth";
import { db } from "@/server/db";
import {
  DEMO_LOGIN_PROVIDER_ID,
  DEMO_SANDBOX_COOKIE,
  DEMO_SANDBOX_TTL_MINUTES,
  isDemoMode,
  isDemoRole,
  type DemoRole,
} from "@/server/demo-config";
import {
  createDemoSandbox,
  DemoCapacityError,
  findSandboxByToken,
  purgeDemoSandbox,
} from "@/server/demo-sandbox";

const ROLE_LANDING_PATH: Readonly<Record<DemoRole, string>> = {
  employee: "/",
  manager: "/goal-centre/team",
  hr: "/admin",
};

function sandboxCookieOptions() {
  return {
    httpOnly: true,
    sameSite: "lax" as const,
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: DEMO_SANDBOX_TTL_MINUTES * 60,
  };
}

function logDemoError(context: string, error: unknown): void {
  const name = error instanceof Error ? error.name : typeof error;
  const code = typeof error === "object" && error !== null && "code" in error ? String(error.code) : "-";
  console.error(`[demo] ${context} failed: ${name} (${code})`);
}

/**
 * Starts (or resumes) the visitor's private 2-hour demo sandbox and signs in as the chosen role.
 * Never trusts an arbitrary employeeId from the browser: the role maps to one of this sandbox's personas.
 */
export async function startDemoAction(formData: FormData): Promise<void> {
  if (!isDemoMode()) redirect("/login");
  const rawRole = formData.get("role");
  const role: DemoRole = isDemoRole(rawRole) ? rawRole : "employee";
  const landing = formData.get("redirectTo") === "home" ? "/" : ROLE_LANDING_PATH[role];

  const store = await cookies();
  const cookieToken = store.get(DEMO_SANDBOX_COOKIE)?.value;
  let sandboxToken: string;

  try {
    const existing = await findSandboxByToken(db(), cookieToken);
    if (existing && cookieToken) {
      sandboxToken = cookieToken;
    } else {
      const created = await createDemoSandbox(db());
      sandboxToken = created.rawToken;
    }
    store.set(DEMO_SANDBOX_COOKIE, sandboxToken, sandboxCookieOptions());
  } catch (error: unknown) {
    if (error instanceof DemoCapacityError) redirect("/login?error=demoFull");
    logDemoError("startDemoAction", error);
    redirect("/login?error=signin");
  }

  try {
    await signIn(DEMO_LOGIN_PROVIDER_ID, { sandboxToken, role, redirectTo: landing });
  } catch (error: unknown) {
    if (error instanceof AuthError) redirect("/login?error=signin");
    throw error;
  }
}

/** Switches the signed-in demo visitor between Employee, Manager (N+1) and HR Admin in place. */
export async function switchDemoRoleAction(formData: FormData): Promise<void> {
  if (!isDemoMode()) redirect("/login");
  const rawRole = formData.get("role");
  if (!isDemoRole(rawRole)) redirect("/");

  const store = await cookies();
  const sandboxToken = store.get(DEMO_SANDBOX_COOKIE)?.value;
  let existing;
  try {
    existing = await findSandboxByToken(db(), sandboxToken);
  } catch (error: unknown) {
    logDemoError("switchDemoRoleAction", error);
    redirect("/login?error=signin");
  }
  if (!existing || !sandboxToken) redirect("/login?expired=1");

  store.set(DEMO_SANDBOX_COOKIE, sandboxToken, sandboxCookieOptions());
  try {
    await signIn(DEMO_LOGIN_PROVIDER_ID, {
      sandboxToken,
      role: rawRole,
      redirectTo: ROLE_LANDING_PATH[rawRole],
    });
  } catch (error: unknown) {
    if (error instanceof AuthError) redirect("/login?error=signin");
    throw error;
  }
}

/** Wipes the visitor's sandbox immediately and provisions a clean new one. */
export async function resetDemoAction(): Promise<void> {
  if (!isDemoMode()) redirect("/login");
  const store = await cookies();
  let sandboxToken: string;

  try {
    const existing = await findSandboxByToken(db(), store.get(DEMO_SANDBOX_COOKIE)?.value);
    if (existing) {
      await purgeDemoSandbox(existing.id, db());
      store.delete(DEMO_SANDBOX_COOKIE);
    }
    const created = await createDemoSandbox(db());
    sandboxToken = created.rawToken;
    store.set(DEMO_SANDBOX_COOKIE, sandboxToken, sandboxCookieOptions());
  } catch (error: unknown) {
    if (error instanceof DemoCapacityError) redirect("/login?error=demoFull");
    logDemoError("resetDemoAction", error);
    redirect("/login?error=signin");
  }

  try {
    await signIn(DEMO_LOGIN_PROVIDER_ID, { sandboxToken, role: "employee", redirectTo: "/" });
  } catch (error: unknown) {
    if (error instanceof AuthError) redirect("/login?error=signin");
    throw error;
  }
}
