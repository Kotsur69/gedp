import { afterEach, describe, expect, it, vi } from "vitest";
import { readEnv } from "@/env";
import { readAuthSettings } from "@/server/auth-settings";
import { isDemoAmei, isDemoMode, isDemoRole } from "@/server/demo-config";
import {
  assertDemoHrDocumentWritable,
  demoVisibleAuditWhere,
  demoVisibleEmployeeWhere,
  isDemoGlobalWriteBlocked,
  isDemoHrTargetAllowed,
  isForeignDemoEmployee,
} from "@/server/demo-guard";
import { decidePermissions, ForbiddenError, NotFoundError, scopedEmployeesWhere } from "@/server/permissions";

describe("demo-config", () => {
  it("reads DEMO_MODE strictly from string true", () => {
    expect(isDemoMode({ DEMO_MODE: "true" })).toBe(true);
    expect(isDemoMode({ DEMO_MODE: "false" })).toBe(false);
    expect(isDemoMode({ DEMO_MODE: "1" })).toBe(false);
    expect(isDemoMode({})).toBe(false);
  });

  it("validates demo roles and DEMO AMEI prefix", () => {
    expect(isDemoRole("employee")).toBe(true);
    expect(isDemoRole("manager")).toBe(true);
    expect(isDemoRole("hr")).toBe(true);
    expect(isDemoRole("admin")).toBe(false);
    expect(isDemoRole(null)).toBe(false);

    expect(isDemoAmei("DEMO1234ABCD")).toBe(true);
    expect(isDemoAmei("AM0001001")).toBe(false);
  });
});

describe("demo-guard isolation and write protection", () => {
  it("returns null filters when demo mode is off", () => {
    expect(demoVisibleEmployeeWhere([1, 2], false)).toBeNull();
    expect(demoVisibleAuditWhere([1, 2], false)).toBeNull();
    expect(isDemoGlobalWriteBlocked(false)).toBe(false);
    expect(isDemoHrTargetAllowed({ demoSandboxIds: undefined }, 99, false)).toBe(true);
    expect(isForeignDemoEmployee({ demoSandboxIds: undefined }, { employeeId: 99, amei: "DEMO1234E" }, false)).toBe(false);
  });

  it("hides other visitors' DEMO* sandboxes while keeping own sandbox and shared company employees visible", () => {
    expect(demoVisibleEmployeeWhere([10, 11], true)).toEqual({
      OR: [{ NOT: { amei: { startsWith: "DEMO" } } }, { id: { in: [10, 11] } }],
    });
    expect(demoVisibleEmployeeWhere(undefined, true)).toEqual({
      NOT: { amei: { startsWith: "DEMO" } },
    });
    expect(demoVisibleAuditWhere([10, 11], true)).toEqual({
      OR: [
        { actorId: null },
        { actorId: { in: [10, 11] } },
        { actor: { NOT: { amei: { startsWith: "DEMO" } } } },
      ],
    });
  });

  it("identifies foreign demo personas and enforces HR write boundary to own sandbox", () => {
    const viewer = { demoSandboxIds: [10, 11, 12, 13] };
    expect(isForeignDemoEmployee(viewer, { employeeId: 10, amei: "DEMOAAAAE" }, true)).toBe(false);
    expect(isForeignDemoEmployee(viewer, { employeeId: 99, amei: "DEMOBBBBE" }, true)).toBe(true);
    expect(isForeignDemoEmployee(viewer, { employeeId: 5, amei: "AM0001005" }, true)).toBe(false);

    expect(isDemoHrTargetAllowed(viewer, 10, true)).toBe(true);
    expect(isDemoHrTargetAllowed(viewer, 5, true)).toBe(false);
    expect(isDemoGlobalWriteBlocked(true)).toBe(true);
  });

  it("assertDemoHrDocumentWritable blocks shared documents, hides foreign sandboxes, and allows own sandbox", async () => {
    const fakeDb = {
      gedpDocument: {
        findUnique: vi.fn(async ({ where }: { where: { id: number } }) => {
          if (where.id === 100) return { employeeId: 10, employee: { amei: "DEMOAAAAE" } };
          if (where.id === 200) return { employeeId: 5, employee: { amei: "AM0001005" } };
          if (where.id === 300) return { employeeId: 99, employee: { amei: "DEMOBBBBE" } };
          return null;
        }),
      },
    };
    const viewer = { demoSandboxIds: [10, 11, 12, 13] };

    await expect(assertDemoHrDocumentWritable(fakeDb, viewer, 100, true)).resolves.toBeUndefined();
    await expect(assertDemoHrDocumentWritable(fakeDb, viewer, 200, true)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(assertDemoHrDocumentWritable(fakeDb, viewer, 300, true)).rejects.toBeInstanceOf(NotFoundError);
    await expect(assertDemoHrDocumentWritable(fakeDb, viewer, 999, true)).resolves.toBeUndefined();
    await expect(assertDemoHrDocumentWritable(fakeDb, viewer, 9_999_999_999, true)).resolves.toBeUndefined();
    await expect(assertDemoHrDocumentWritable(fakeDb, viewer, 200, false)).resolves.toBeUndefined();
  });
});

describe("permissions & env integration in DEMO_MODE", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("isolates foreign sandbox subjects and makes shared company rows read-only for demo HR", () => {
    vi.stubEnv("DEMO_MODE", "true");
    const hrViewer = { id: 13, isHrAdmin: true, demoSandboxIds: [10, 11, 12, 13] };

    // Own sandbox employee: HR can view and edit.
    expect(
      decidePermissions(hrViewer, { employeeId: 10, amei: "DEMOAAAAE", managerId: 12, validatorOverrideId: null }, false),
    ).toEqual({ view: true, edit: true, validate: false });

    // Shared seeded company employee: HR can view, cannot edit.
    expect(
      decidePermissions(hrViewer, { employeeId: 5, amei: "AM0001005", managerId: 2, validatorOverrideId: null }, false),
    ).toEqual({ view: true, edit: false, validate: false });

    // Another visitor's sandbox employee: completely invisible.
    expect(
      decidePermissions(hrViewer, { employeeId: 99, amei: "DEMOBBBBE", managerId: 98, validatorOverrideId: null }, false),
    ).toEqual({ view: false, edit: false, validate: false });

    // scopedEmployeesWhere includes the demo isolation clause.
    expect(JSON.stringify(scopedEmployeesWhere(hrViewer))).toContain("DEMO");
  });

  it("enables demoMode in authSettings and allows production startup without SMTP when DEMO_MODE=true", () => {
    const auth = readAuthSettings({ DEMO_MODE: "true", NODE_ENV: "development" });
    expect(auth.demoMode).toBe(true);

    const env = readEnv({
      NODE_ENV: "production",
      DEMO_MODE: "true",
      DATABASE_URL: "postgresql://gedp_app:secret@db.example.com:6543/postgres?sslmode=require",
      AUTH_SECRET: "a".repeat(32),
      CRON_SECRET: "AbCdEfGhIjKlMnOpQrStUvWxYz012345",
    });
    expect(env.NODE_ENV).toBe("production");
  });
});
