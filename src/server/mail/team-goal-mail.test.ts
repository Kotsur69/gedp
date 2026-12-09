import { describe, expect, it, vi } from "vitest";
import type { OutboxWriter } from "./outbox";
import { composeTeamGoalMail, enqueueTeamGoalMail, TEAM_GOAL_MAIL_KIND } from "./team-goal-mail";

// N5 (v2-15): content of the team goal mail, both languages, and its outbox rows.

const BASE = {
  managerName: "Anna Nowak",
  cycleYear: 2027,
  requiredWeightSum: 100,
  link: "https://gedp.example.com/goal-centre",
};

describe("[v2-15] N5 team goal mail", () => {
  it("added to the plan, weights already at the sum: who, the year, status and link, Polish first", () => {
    const mail = composeTeamGoalMail({ ...BASE, recipient: { delivery: "ADDED_TO_PLAN", status: "SZKIC", weightTotal: 100 } });
    expect(mail.subject).toBe("GEDP 2027: nowy cel zespołowy od Anna Nowak | GEDP 2027: new team goal from Anna Nowak");
    expect(mail.text.indexOf("Anna Nowak przypisuje Ci cel zespołowy")).toBeLessThan(mail.text.indexOf("has assigned you"));
    expect(mail.text).toContain("https://gedp.example.com/goal-centre");
    expect(mail.text).not.toContain("wróciły do Ciebie");
    expect(mail.text).not.toContain("Suma wag");
  });

  it("sent back over the sum: says the plan came back and what the weights must add up to", () => {
    const mail = composeTeamGoalMail({
      ...BASE,
      recipient: { delivery: "SENT_TO_EMPLOYEE", status: "ZMIENIONY_PRZEZ_N1", weightTotal: 130 },
    });
    expect(mail.text).toContain("Twoje cele wróciły do Ciebie");
    expect(mail.text).toContain("Suma wag w Twoim planie wynosi teraz 130%");
    expect(mail.text).toContain("add up to 130%");
    expect(mail.text).toContain("Zmieniony przez N+1");
  });

  it("a name with control characters cannot break the subject (header injection)", () => {
    const mail = composeTeamGoalMail({
      ...BASE,
      managerName: "Anna\r\nBcc: x@example.com",
      recipient: { delivery: "ADDED_TO_PLAN", status: "SZKIC", weightTotal: 100 },
    });
    expect(mail.subject).not.toMatch(/[\r\n]/);
  });

  it("queues one row per deliverable recipient with a per-assignment dedupe key; a bad address is skipped", async () => {
    const createManyAndReturn = vi.fn(async ({ data }: { data: unknown[] }) => data.map((_, index) => ({ id: BigInt(index + 1) })));
    const writer = { notificationOutbox: { createManyAndReturn } } as unknown as OutboxWriter;
    const recipient = { delivery: "ADDED_TO_PLAN" as const, status: "SZKIC" as const, weightTotal: 100 };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    const ids = await enqueueTeamGoalMail(
      writer,
      {
        cascadeGroupId: "0b6f8c2e-0000-4000-8000-000000000001",
        managerName: "Anna Nowak",
        cycleYear: 2027,
        requiredWeightSum: 100,
        recipients: [
          { ...recipient, employeeId: 7, email: "a@example.com" },
          { ...recipient, employeeId: 8, email: "not an address" },
        ],
      },
      { env: { GEDP_APP_URL: "https://gedp.example.com" } },
    );

    expect(ids).toEqual([BigInt(1)]);
    const [{ data }] = createManyAndReturn.mock.calls[0] as unknown as [{ data: Record<string, unknown>[] }];
    expect(data).toEqual([
      expect.objectContaining({
        kind: TEAM_GOAL_MAIL_KIND,
        recipientEmployeeId: 7,
        toAddress: "a@example.com",
        dedupeKey: "n5:0b6f8c2e-0000-4000-8000-000000000001:7",
      }),
    ]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("employee 8"));
    warn.mockRestore();
  });
});
