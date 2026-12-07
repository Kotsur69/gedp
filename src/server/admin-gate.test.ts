import { describe, expect, it, vi } from "vitest";
import type { EmployeeAccessRow } from "./access";
import { adminGate, isAdminPageLoad, isAdminPath } from "./admin-gate";

const hr: EmployeeAccessRow = {
  id: 7,
  firstName: "Anna",
  lastName: "Nowak",
  isHrAdmin: true,
  isActive: true,
  isWhiteCollar: true,
};
const employee: EmployeeAccessRow = { ...hr, isHrAdmin: false };

describe("isAdminPath", () => {
  it.each(["/admin", "/admin/", "/admin/import", "/admin/cycles/2027", "/admin//x"])(
    "matches %s",
    (path) => {
      expect(isAdminPath(path)).toBe(true);
    },
  );

  it.each(["/", "/administrator", "/admin-x", "/reports", "/goal-centre/admin", "/Admin", "/%61dmin/import"])("ignores %s", (path) => {
    expect(isAdminPath(path)).toBe(false);
  });
});

describe("isAdminPageLoad", () => {
  const none = new Headers();

  it.each(["GET", "HEAD", "get"])("gates a %s page load of the panel", (method) => {
    expect(isAdminPageLoad(method, none, "/admin/import")).toBe(true);
  });

  it("leaves Server Actions, client-side RSC fetches and other paths alone", () => {
    expect(isAdminPageLoad("POST", none, "/admin/import")).toBe(false);
    expect(isAdminPageLoad("GET", new Headers({ rsc: "1" }), "/admin/import")).toBe(false);
    expect(isAdminPageLoad("GET", none, "/reports")).toBe(false);
  });
});

describe("adminGate", () => {
  it("forbids a signed-in, active White Collar employee without the HR role", async () => {
    await expect(adminGate("7", async () => employee)).resolves.toBe("forbidden");
  });

  it("lets HR through", async () => {
    await expect(adminGate("7", async () => hr)).resolves.toBe("pass");
  });

  it.each([
    ["unknown", null],
    ["inactive", { ...employee, isActive: false }],
    ["not White Collar", { ...employee, isWhiteCollar: false }],
  ])("leaves the %s case to the page (redirect to /no-access)", async (_label, row) => {
    await expect(adminGate("7", async () => row)).resolves.toBe("pass");
  });

  it.each([undefined, "", "abc", "0"])("does not touch the database for session id %s", async (raw) => {
    const load = vi.fn();
    await expect(adminGate(raw, load)).resolves.toBe("pass");
    expect(load).not.toHaveBeenCalled();
  });

  it("looks the employee up by the parsed id", async () => {
    const load = vi.fn(async () => employee);
    await adminGate("42", load);
    expect(load).toHaveBeenCalledWith(42);
  });
});
