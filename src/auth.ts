import NextAuth from "next-auth";
import Credentials from "next-auth/providers/credentials";
import { z } from "zod";
import { authConfig, authSettings } from "@/auth.config";
import { DEV_LOGIN_PROVIDER_ID, PASSWORD_LOGIN_PROVIDER_ID } from "@/server/auth-settings";
import { db } from "@/server/db";
import { DEMO_LOGIN_PROVIDER_ID, DEMO_ROLES } from "@/server/demo-config";
import { employeeIdForDemoRole, findSandboxByToken } from "@/server/demo-sandbox";
import { authenticateWithPassword } from "@/server/password-login";

// Login providers are chosen by configuration (ACC-03). Today only the dev picker exists;
// the production provider (Microsoft Entra ID or LDAP/AD, Q-01) is added to `providers` below
// when IT decides - the rest of the app only ever sees `auth()` and an e-mail address.

const devLoginInput = z.object({ employeeId: z.coerce.number().int().positive() });

const devLogin = Credentials({
  id: DEV_LOGIN_PROVIDER_ID,
  name: "Logowanie testowe",
  credentials: { employeeId: {} },
  async authorize(raw) {
    const parsed = devLoginInput.safeParse(raw);
    if (!parsed.success) return null;
    const employee = await db().employee.findUnique({
      where: { id: parsed.data.employeeId },
      select: { id: true, email: true, firstName: true, lastName: true },
    });
    if (!employee) return null;
    // Inactive / non-White-Collar people can still sign in here: the access gate then shows
    // them the "no access" page, which is exactly what the picker is for when testing.
    return { id: String(employee.id), email: employee.email, name: `${employee.firstName} ${employee.lastName}` };
  },
});

// Test / demo accounts with a password (scripts/create-test-logins.ts).
const passwordLogin = Credentials({
  id: PASSWORD_LOGIN_PROVIDER_ID,
  name: "Password",
  credentials: { email: {}, password: {} },
  authorize: (raw) => authenticateWithPassword(db(), raw),
});

// Public demo sandbox sign-in: resolves the visitor's own sandbox token + role to one of their
// temporary personas. Never trusts an arbitrary employeeId from the client.
const demoLoginInput = z.object({
  sandboxToken: z.string().min(16).max(200),
  role: z.enum(DEMO_ROLES),
});

const demoLogin = Credentials({
  id: DEMO_LOGIN_PROVIDER_ID,
  name: "Demo sandbox",
  credentials: { sandboxToken: {}, role: {} },
  async authorize(raw) {
    const parsed = demoLoginInput.safeParse(raw);
    if (!parsed.success) return null;
    const sandbox = await findSandboxByToken(db(), parsed.data.sandboxToken);
    if (!sandbox) return null;
    const employeeId = employeeIdForDemoRole(sandbox, parsed.data.role);
    const employee = await db().employee.findUnique({
      where: { id: employeeId },
      select: { id: true, email: true, firstName: true, lastName: true },
    });
    if (!employee) return null;
    return { id: String(employee.id), email: employee.email, name: `${employee.firstName} ${employee.lastName}` };
  },
});

export const { handlers, auth, signIn, signOut } = NextAuth({
  ...authConfig,
  // In DEMO_MODE, only the sandbox provider is mounted: password and dev pickers are completely disabled.
  providers: authSettings.demoMode
    ? [demoLogin]
    : [...(authSettings.passwordLogin ? [passwordLogin] : []), ...(authSettings.devLogin ? [devLogin] : [])],
});
