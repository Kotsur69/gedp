import { describe, expect, it } from "vitest";
import { groupCompletionRows, type CompletionRows } from "@/server/team";
import {
  buildCompletenessReport,
  buildOverdueReport,
  buildProgressReport,
  buildStatusReport,
  DAY_MS,
  limitGroups,
  reportPeople,
} from "./builders";
import type { PersonRef, ReportPerson } from "./population";

const T0 = new Date("2027-01-10T08:00:00Z");
const ref = (id: number, name: string): PersonRef => ({ id, amei: `AM${String(id).padStart(7, "0")}`, name });

function person(id: number, overrides: Partial<ReportPerson> = {}): ReportPerson {
  return {
    ...ref(id, `Person ${id}`),
    department: "IT",
    location: "A",
    manager: ref(100, "Manager"),
    validatorOverride: null,
    document: null,
    ...overrides,
  };
}

type Status = NonNullable<ReportPerson["document"]>["status"];
const withDocument = (id: number, status: Status, extra: Partial<ReportPerson> = {}) =>
  person(id, { document: { id: id * 10, status, updatedAt: T0 }, ...extra });

describe("[RPT-01] buildStatusReport", () => {
  const people = [
    person(1),
    withDocument(2, "SZKIC"),
    withDocument(3, "DO_WALIDACJI"),
    withDocument(4, "DO_WALIDACJI"),
    withDocument(5, "ZATWIERDZONY"),
  ];

  it("counts people per status, people without a document as NONE", () => {
    const report = buildStatusReport(people, null);
    expect(report.counts).toEqual({ NONE: 1, SZKIC: 1, DO_WALIDACJI: 2, ZWROCONY: 0, ZMIENIONY_PRZEZ_N1: 0, ZATWIERDZONY: 1 });
    expect(report.total).toBe(5);
    expect(report.rows).toHaveLength(5);
  });

  it("the status filter narrows the list, not the counts", () => {
    const report = buildStatusReport(people, "DO_WALIDACJI");
    expect(report.rows.map((p) => p.id)).toEqual([3, 4]);
    expect(report.counts.SZKIC).toBe(1);
    expect(buildStatusReport(people, "NONE").rows.map((p) => p.id)).toEqual([1]);
    expect(buildStatusReport(people, "ZWROCONY").rows).toEqual([]);
  });
});

describe("[RPT-02] buildCompletenessReport", () => {
  const completion: CompletionRows = {
    rules: {
      minPerformanceGoals: 1,
      requiredWeightSum: 100,
      minDevelopmentGoals: 1,
      maxPerformanceGoals: null,
      maxDevelopmentGoals: null,
      minGoalWeight: 0,
    },
    templates: [
      { id: 1, type: "PRZYWODZTWO" },
      { id: 2, type: "WARTOSCI" },
      { id: 3, type: "BHP" },
    ],
    acks: [
      // Document 10: complete. Document 20: values not acknowledged, BHP without a commitment.
      { documentId: 10, templateId: 1, hsCommitment: null, acknowledgedAt: T0 },
      { documentId: 10, templateId: 2, hsCommitment: null, acknowledgedAt: T0 },
      { documentId: 10, templateId: 3, hsCommitment: "Report near misses", acknowledgedAt: T0 },
      { documentId: 20, templateId: 1, hsCommitment: null, acknowledgedAt: T0 },
      { documentId: 20, templateId: 3, hsCommitment: "   ", acknowledgedAt: T0 },
    ],
    performanceGoals: [
      { documentId: 10, state: "W_PLANIE", weight: 60, updatedAt: T0 },
      { documentId: 10, state: "W_PLANIE", weight: 40, updatedAt: T0 },
      { documentId: 20, state: "W_PLANIE", weight: 70, updatedAt: T0 },
      // Drafts and cancelled goals add no weight.
      { documentId: 20, state: "SZKIC", weight: 30, updatedAt: T0 },
      { documentId: 20, state: "ANULOWANY", weight: 30, updatedAt: T0 },
    ],
    developmentGoals: [
      { documentId: 10, state: "W_PLANIE", updatedAt: T0 },
      { documentId: 20, state: "SZKIC", updatedAt: T0 },
    ],
  };
  const rows = groupCompletionRows(completion);
  const complete = withDocument(1, "ZATWIERDZONY");
  const partial = withDocument(2, "SZKIC");
  const noDocument = person(3);
  const ALL_ISSUES = ["groupGoalsNotAcknowledged", "noSafetyCommitment", "weightSumNot100", "noDevelopmentGoal"];

  it("lists only incomplete people with each issue they have and the weight sum", () => {
    const report = buildCompletenessReport([complete, partial, noDocument], rows, null);
    expect(report.total).toBe(3);
    expect(report.incomplete).toBe(2);
    expect(report.requiredWeightSum).toBe(100);
    expect(report.rows.map((row) => [row.person.id, row.issues, row.weightSum])).toEqual([
      [2, ALL_ISSUES, 70],
      [3, ALL_ISSUES, 0],
    ]);
    expect(report.counts).toEqual({
      groupGoalsNotAcknowledged: 2,
      noSafetyCommitment: 2,
      weightSumNot100: 2,
      noDevelopmentGoal: 2,
    });
  });

  it("reports only the failing check: weight sum alone", () => {
    const weightOnly = groupCompletionRows({
      ...completion,
      performanceGoals: [{ documentId: 10, state: "W_PLANIE", weight: 90, updatedAt: T0 }],
    });
    const report = buildCompletenessReport([complete], weightOnly, null);
    expect(report.rows).toEqual([{ person: complete, issues: ["weightSumNot100"], weightSum: 90 }]);
  });

  it("the issue filter keeps people with that issue; counts stay", () => {
    const weightOnly = groupCompletionRows({
      ...completion,
      performanceGoals: [
        { documentId: 10, state: "W_PLANIE", weight: 90, updatedAt: T0 },
        { documentId: 20, state: "W_PLANIE", weight: 100, updatedAt: T0 },
      ],
    });
    const report = buildCompletenessReport([complete, partial], weightOnly, "weightSumNot100");
    expect(report.rows.map((row) => row.person.id)).toEqual([1]);
    expect(report.counts.noSafetyCommitment).toBe(1);
  });

  it("a cycle without Group goal templates counts them as not acknowledged", () => {
    const noTemplates = groupCompletionRows({ ...completion, templates: [] });
    const [row] = buildCompletenessReport([complete], noTemplates, null).rows;
    expect(row?.issues).toEqual(["groupGoalsNotAcknowledged", "noSafetyCommitment"]);
  });
});

describe("[RPT-03] buildOverdueReport", () => {
  const now = new Date("2027-02-01T12:00:00Z");
  const daysAgo = (days: number) => new Date(now.getTime() - days * DAY_MS);
  const managerA = ref(100, "Anna Zając");
  const managerB = ref(200, "Bartosz Adamski");
  const override = ref(300, "Celina Walidator");

  const people = [
    withDocument(1, "DO_WALIDACJI", { manager: managerA }),
    withDocument(2, "DO_WALIDACJI", { manager: managerA }),
    withDocument(3, "DO_WALIDACJI", { manager: managerB }),
    withDocument(4, "DO_WALIDACJI", { manager: null, validatorOverride: override }),
    withDocument(5, "DO_WALIDACJI", { manager: null }),
    withDocument(6, "SZKIC", { manager: managerB }),
    withDocument(7, "DO_WALIDACJI", { manager: managerB }),
  ];
  const since = new Map([
    [10, daysAgo(10)],
    [20, daysAgo(30)],
    [30, daysAgo(8)],
    [40, daysAgo(9)],
    [50, daysAgo(7.5)],
    [60, daysAgo(100)],
    // Exactly 7 days: not "longer than 7".
    [70, daysAgo(7)],
  ]);

  it("lists documents waiting longer than N days, grouped per validator, worst group first", () => {
    const report = buildOverdueReport(people, since, 7, now);
    expect(report.total).toBe(5);
    expect(report.days).toBe(7);
    const summary = report.groups.map((group) => [
      group.validator?.name ?? null,
      group.isOverride,
      group.items.map((item) => [item.person.id, item.daysWaiting]),
    ]);
    expect(summary).toEqual([
      ["Anna Zając", false, [[2, 30], [1, 10]]],
      ["Bartosz Adamski", false, [[3, 8]]],
      ["Celina Walidator", true, [[4, 9]]],
      [null, false, [[5, 7]]],
    ]);
  });

  it("a larger N shows fewer documents", () => {
    const ids = buildOverdueReport(people, since, 20, now).groups.flatMap((g) => g.items.map((i) => i.person.id));
    expect(ids).toEqual([2]);
  });

  it("separates N+1 and override blocks of the same validator, so the override label is never mixed", () => {
    const both = [
      withDocument(1, "DO_WALIDACJI", { manager: override }),
      withDocument(2, "DO_WALIDACJI", { manager: null, validatorOverride: override }),
    ];
    const report = buildOverdueReport(both, new Map([[10, daysAgo(9)], [20, daysAgo(9)]]), 7, now);
    expect(report.groups.map((g) => [g.validator?.id, g.isOverride, g.items.map((i) => i.person.id)])).toEqual([
      [300, false, [1]],
      [300, true, [2]],
    ]);
  });

  it("'longer than N days' is strict: exactly N x 24 h is not overdue, one millisecond more is", () => {
    const exact = new Date(now.getTime() - 7 * DAY_MS);
    const justOver = new Date(now.getTime() - 7 * DAY_MS - 1);
    const people = [withDocument(1, "DO_WALIDACJI"), withDocument(2, "DO_WALIDACJI")];
    const report = buildOverdueReport(people, new Map([[10, exact], [20, justOver]]), 7, now);
    expect(report.groups.flatMap((g) => g.items.map((i) => [i.person.id, i.daysWaiting]))).toEqual([[2, 7]]);
  });

  it("limitGroups cuts the screen list across groups in report order", () => {
    const report = buildOverdueReport(people, since, 7, now);
    const cut = limitGroups(report.groups, 3);
    expect(cut.map((g) => g.items.map((i) => i.person.id))).toEqual([[2, 1], [3]]);
    expect(limitGroups(report.groups, 100)).toEqual(report.groups);
    expect(limitGroups(report.groups, 0)).toEqual([]);
  });

  it("falls back to the document's last update without a status history row", () => {
    const report = buildOverdueReport([withDocument(8, "DO_WALIDACJI")], new Map(), 1, now);
    expect(report.groups[0]?.items[0]).toMatchObject({ since: T0, daysWaiting: 22 });
  });
});

describe("[RPT-04] buildProgressReport", () => {
  const people = [
    withDocument(1, "ZATWIERDZONY", { department: "Zakup" }),
    withDocument(2, "ZATWIERDZONY", { department: "Analityka" }),
    withDocument(3, "SZKIC", { department: "Analityka" }),
    person(4, { department: null }),
    withDocument(5, "ZATWIERDZONY", { department: "Łódź" }),
  ];
  const goals = [
    { documentId: 10, progress: 0 },
    { documentId: 10, progress: 100 },
    { documentId: 20, progress: 50 },
    { documentId: 20, progress: 75 },
    { documentId: 30, progress: 100 },
    // A goal of a document outside the report is never counted.
    { documentId: 999, progress: 100 },
  ];

  it("counts goals per progress bucket and department, Polish order, no department last", () => {
    const report = buildProgressReport(people, goals);
    expect(report.rows.map((row) => [row.department, row.people, row.goals, row.progress])).toEqual([
      ["Analityka", 2, 3, { DO_ROZPOCZECIA: 0, W_TRAKCIE: 2, UKONCZONY: 1 }],
      ["Łódź", 1, 0, { DO_ROZPOCZECIA: 0, W_TRAKCIE: 0, UKONCZONY: 0 }],
      ["Zakup", 1, 2, { DO_ROZPOCZECIA: 1, W_TRAKCIE: 0, UKONCZONY: 1 }],
      [null, 1, 0, { DO_ROZPOCZECIA: 0, W_TRAKCIE: 0, UKONCZONY: 0 }],
    ]);
    expect(report.total).toEqual({
      department: null,
      people: 5,
      goals: 5,
      progress: { DO_ROZPOCZECIA: 1, W_TRAKCIE: 2, UKONCZONY: 2 },
    });
  });

  it("is empty for nobody", () => {
    expect(buildProgressReport([], goals)).toMatchObject({ rows: [], total: { people: 0, goals: 0 } });
  });
});

describe("reportPeople", () => {
  it("names the listed people; the aggregated progress report names nobody", () => {
    const people = [withDocument(1, "SZKIC")];
    expect(reportPeople(buildStatusReport(people, null)).map((p) => p.id)).toEqual([1]);
    expect(reportPeople(buildProgressReport(people, []))).toEqual([]);
  });
});
