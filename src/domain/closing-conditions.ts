// Closing conditions of a GEDP document (WF-C1..C5, slide 5). Pure and client-safe.
// - checkClosingConditions: is the whole document complete? Team counters, reports and BI.
// - checkPackageConditions: may the owner send (or close) it? O1 (Mati, 9.12.2026): only the
//   performance goals are sent and approved, so only WF-C4 gates "Wyślij do walidacji"; Group goals
//   and development goals stay editable outside the package and no longer block the send. The server
//   re-checks it inside the transaction (src/server/workflow.ts); the UI lists what is missing.
//
//   WF-C1  Leadership goal acknowledged
//   WF-C2  Group Values acknowledged
//   WF-C3  BHP: own commitment written (non-empty)
//   WF-C4  >= cycle.minPerformanceGoals in the plan AND their weight sum = cycle.requiredWeightSum
//          AND (v2-05) <= cycle.maxPerformanceGoals in the plan when HR set a maximum
//          AND (v2-05, Mati 8.12.2026) every goal in the plan weighs >= cycle.minGoalWeight
//   WF-C5  >= cycle.minDevelopmentGoals in the plan AND (v2-05) <= cycle.maxDevelopmentGoals
//
// Thresholds come from the cycle, never from this file: HR sets them per cycle (D8; database
// defaults 1 / 100 / 1, no maximum).

export type ClosingGroupGoalType = "PRZYWODZTWO" | "WARTOSCI" | "BHP";
export type ClosingGoalState = "SZKIC" | "W_PLANIE" | "ANULOWANY";

/** Per-cycle thresholds (cycle.min_performance_goals, required_weight_sum, min_development_goals, max_*). */
export interface ClosingCycleConfig {
  minPerformanceGoals: number;
  requiredWeightSum: number;
  minDevelopmentGoals: number;
  /** v2-05: null = no limit, so the "at most" check does not apply. */
  maxPerformanceGoals: number | null;
  maxDevelopmentGoals: number | null;
  /** v2-05: 0 or 1 = no minimum beyond the 1% every weight has, so the check does not apply. */
  minGoalWeight: number;
}

/** What the conditions look at in one document. */
export interface ClosingDocument {
  /** One entry per HR template of the cycle. */
  groupGoals: readonly { type: ClosingGroupGoalType; isAcknowledged: boolean; commitment: string | null }[];
  performanceGoals: readonly { state: ClosingGoalState; weight: number | null }[];
  developmentGoals: readonly { state: ClosingGoalState }[];
  cycle: ClosingCycleConfig;
}

type NoParams = Record<string, never>;

/**
 * One unmet condition: `key` is the message key (messages/*.json), `params` its ICU arguments, so
 * the UI renders e.g. "Brakuje: potwierdzenia Wartości firmy, sumy wag 100% – obecnie 80%".
 */
export type MissingCondition =
  | { condition: "WF-C1"; key: "workflow.conditions.leadershipAcknowledged"; params: NoParams }
  | { condition: "WF-C2"; key: "workflow.conditions.valuesAcknowledged"; params: NoParams }
  | { condition: "WF-C3"; key: "workflow.conditions.safetyCommitment"; params: NoParams }
  | { condition: "WF-C4"; key: "workflow.conditions.minPerformanceGoals"; params: { min: number; current: number } }
  | { condition: "WF-C4"; key: "workflow.conditions.maxPerformanceGoals"; params: { max: number; current: number } }
  | { condition: "WF-C4"; key: "workflow.conditions.weightSum"; params: { required: number; current: number } }
  | { condition: "WF-C4"; key: "workflow.conditions.minGoalWeight"; params: { min: number; count: number } }
  | { condition: "WF-C5"; key: "workflow.conditions.minDevelopmentGoals"; params: { min: number; current: number } }
  | { condition: "WF-C5"; key: "workflow.conditions.maxDevelopmentGoals"; params: { max: number; current: number } };

export type MissingConditionKey = MissingCondition["key"];

export interface ClosingConditionsResult {
  /** True when nothing is missing: the document may be sent. */
  ok: boolean;
  /** Every unmet condition, in slide order. */
  missing: MissingCondition[];
}

/** The two counters of the team view (v2-04): Part 1 Group goals vs Parts 2-3 own goals. */
export type ClosingSection = "groupGoals" | "goals";

/**
 * Which counter each check belongs to. A Record over every message key, so a new condition fails to
 * compile until it is assigned, and every total below follows it.
 */
const SECTION_OF_CONDITION: Readonly<Record<MissingConditionKey, ClosingSection>> = {
  "workflow.conditions.leadershipAcknowledged": "groupGoals",
  "workflow.conditions.valuesAcknowledged": "groupGoals",
  "workflow.conditions.safetyCommitment": "groupGoals",
  "workflow.conditions.minPerformanceGoals": "goals",
  "workflow.conditions.maxPerformanceGoals": "goals",
  "workflow.conditions.weightSum": "goals",
  "workflow.conditions.minGoalWeight": "goals",
  "workflow.conditions.minDevelopmentGoals": "goals",
  "workflow.conditions.maxDevelopmentGoals": "goals",
};

const CONDITION_KEYS = Object.keys(SECTION_OF_CONDITION) as MissingConditionKey[];

/** Every weight is at least 1% (GOAL_WEIGHT_MIN in performance-goal.ts), so a minimum of 0 or 1 adds nothing. */
const WEIGHT_FLOOR = 1;

const hasMinGoalWeight = (cycle: ClosingCycleConfig): boolean => cycle.minGoalWeight > WEIGHT_FLOOR;

/**
 * v2-05: checks that exist only in a cycle where HR set the limit - an "at most" check needs a
 * maximum, the minimum-weight check a minimum above 1%.
 */
const APPLIES_WHEN: Partial<Record<MissingConditionKey, (cycle: ClosingCycleConfig) => boolean>> = {
  "workflow.conditions.maxPerformanceGoals": (cycle) => cycle.maxPerformanceGoals !== null,
  "workflow.conditions.maxDevelopmentGoals": (cycle) => cycle.maxDevelopmentGoals !== null,
  "workflow.conditions.minGoalWeight": hasMinGoalWeight,
};

function countInSection(sections: readonly ClosingSection[], section: ClosingSection): number {
  return sections.filter((candidate) => candidate === section).length;
}

/** Every check checkClosingConditions can report, derived from SECTION_OF_CONDITION (9 since v2-05). */
export const CLOSING_CONDITION_COUNT = CONDITION_KEYS.length;

/** The checks that apply in a cycle: all but the "at most" checks of a limit HR left empty. */
export function applicableConditionKeys(cycle: ClosingCycleConfig): MissingConditionKey[] {
  return CONDITION_KEYS.filter((key) => APPLIES_WHEN[key]?.(cycle) ?? true);
}

/**
 * Checks per counter in a cycle, derived from SECTION_OF_CONDITION: 3 + 3 without limits, up to
 * 3 + 6 with both maximums and a minimum weight (v2-04 counters "Cele Grupy x/3", "Cele x/n").
 */
export function closingSectionTotals(cycle: ClosingCycleConfig): Record<ClosingSection, number> {
  const sections = applicableConditionKeys(cycle).map((key) => SECTION_OF_CONDITION[key]);
  return { groupGoals: countInSection(sections, "groupGoals"), goals: countInSection(sections, "goals") };
}

const THRESHOLDS = ["minPerformanceGoals", "requiredWeightSum", "minDevelopmentGoals", "minGoalWeight"] as const;
const LIMITS = ["maxPerformanceGoals", "maxDevelopmentGoals"] as const;

const isCount = (value: unknown): boolean => Number.isInteger(value) && (value as number) >= 0;

/**
 * A cycle row is data from the database; a negative or fractional threshold is a configuration
 * error and must fail loudly rather than let incomplete documents through. The database refuses
 * negative values too (CHECK cycle_closing_thresholds_non_negative), so this is a second guard.
 */
function assertCycleConfig(cycle: ClosingCycleConfig): void {
  // Named fields only: a full cycle row may be passed and carries other columns.
  for (const name of THRESHOLDS) {
    const value = cycle[name];
    if (!isCount(value)) {
      throw new RangeError(`Closing conditions: cycle.${name} must be a non-negative integer, got ${String(value)}`);
    }
  }
  // undefined is refused too: a caller that forgot to read the column must not silently lose the check.
  for (const name of LIMITS) {
    const value = cycle[name];
    if (value !== null && !isCount(value)) {
      throw new RangeError(`Closing conditions: cycle.${name} must be null or a non-negative integer, got ${String(value)}`);
    }
  }
}

/**
 * A type with no HR template cannot be confirmed, so it counts as missing: sending a document
 * whose Group goals were never configured would skip WF-C1..C3 silently.
 */
function isGroupTypeDone(document: ClosingDocument, type: ClosingGroupGoalType): boolean {
  const goals = document.groupGoals.filter((goal) => goal.type === type);
  if (goals.length === 0) return false;
  return type === "BHP"
    ? goals.every((goal) => goal.isAcknowledged && (goal.commitment?.trim() ?? "") !== "")
    : goals.every((goal) => goal.isAcknowledged);
}

/** WF-C1..C5 for one document. Drafts and cancelled goals neither count nor add weight. */
export function checkClosingConditions(document: ClosingDocument): ClosingConditionsResult {
  assertCycleConfig(document.cycle);
  const { minPerformanceGoals, requiredWeightSum, minDevelopmentGoals, maxPerformanceGoals, maxDevelopmentGoals } =
    document.cycle;
  const missing: MissingCondition[] = [];

  if (!isGroupTypeDone(document, "PRZYWODZTWO")) {
    missing.push({ condition: "WF-C1", key: "workflow.conditions.leadershipAcknowledged", params: {} });
  }
  if (!isGroupTypeDone(document, "WARTOSCI")) {
    missing.push({ condition: "WF-C2", key: "workflow.conditions.valuesAcknowledged", params: {} });
  }
  if (!isGroupTypeDone(document, "BHP")) {
    missing.push({ condition: "WF-C3", key: "workflow.conditions.safetyCommitment", params: {} });
  }

  const performanceInPlan = document.performanceGoals.filter((goal) => goal.state === "W_PLANIE");
  if (performanceInPlan.length < minPerformanceGoals) {
    missing.push({
      condition: "WF-C4",
      key: "workflow.conditions.minPerformanceGoals",
      params: { min: minPerformanceGoals, current: performanceInPlan.length },
    });
  }
  if (maxPerformanceGoals !== null && performanceInPlan.length > maxPerformanceGoals) {
    missing.push({
      condition: "WF-C4",
      key: "workflow.conditions.maxPerformanceGoals",
      params: { max: maxPerformanceGoals, current: performanceInPlan.length },
    });
  }
  // Reported whenever it is off, also with no goal in the plan ("obecnie 0%"), so the owner always
  // sees the current sum next to the button.
  const weightSum = performanceInPlan.reduce((sum, goal) => sum + (goal.weight ?? 0), 0);
  if (weightSum !== requiredWeightSum) {
    missing.push({
      condition: "WF-C4",
      key: "workflow.conditions.weightSum",
      params: { required: requiredWeightSum, current: weightSum },
    });
  }
  // A goal can sit below the minimum when HR raised it after the goal entered the plan: the forms
  // check the minimum only when a weight changes, so sending is where every goal must meet it.
  if (hasMinGoalWeight(document.cycle)) {
    const { minGoalWeight } = document.cycle;
    const belowMinimum = performanceInPlan.filter((goal) => (goal.weight ?? 0) < minGoalWeight).length;
    if (belowMinimum > 0) {
      missing.push({
        condition: "WF-C4",
        key: "workflow.conditions.minGoalWeight",
        params: { min: minGoalWeight, count: belowMinimum },
      });
    }
  }

  const developmentInPlan = document.developmentGoals.filter((goal) => goal.state === "W_PLANIE").length;
  if (developmentInPlan < minDevelopmentGoals) {
    missing.push({
      condition: "WF-C5",
      key: "workflow.conditions.minDevelopmentGoals",
      params: { min: minDevelopmentGoals, current: developmentInPlan },
    });
  }
  if (maxDevelopmentGoals !== null && developmentInPlan > maxDevelopmentGoals) {
    missing.push({
      condition: "WF-C5",
      key: "workflow.conditions.maxDevelopmentGoals",
      params: { max: maxDevelopmentGoals, current: developmentInPlan },
    });
  }

  return { ok: missing.length === 0, missing };
}

/**
 * O1 (Mati, 9.12.2026): the conditions that gate SEND and CLOSE - the package, i.e. performance
 * goals only. Every WF-C4 check that checkClosingConditions reports, in the same order.
 */
export const PACKAGE_CONDITIONS: readonly MissingCondition["condition"][] = Object.freeze(["WF-C4"]);

/** May the owner send (or close) the document? WF-C4 only; see checkClosingConditions for completeness. */
export function checkPackageConditions(document: ClosingDocument): ClosingConditionsResult {
  const missing = checkClosingConditions(document).missing.filter((item) => PACKAGE_CONDITIONS.includes(item.condition));
  return { ok: missing.length === 0, missing };
}

/**
 * Performance goal drafts: they never block sending, but sending locks them unfinished. Development
 * goal drafts are not counted: they stay editable after the send (O1).
 */
export interface UnfinishedDrafts {
  performance: number;
}

export const NO_UNFINISHED_DRAFTS: UnfinishedDrafts = { performance: 0 };

/**
 * Drafts the send would lock, for the warning before "Wyślij do walidacji". Sending with drafts
 * stays allowed (HR has not ruled on it), the owner is only asked to confirm.
 */
export function countUnfinishedDrafts(document: Pick<ClosingDocument, "performanceGoals">): UnfinishedDrafts {
  return { performance: document.performanceGoals.filter((goal) => goal.state === "SZKIC").length };
}

export interface ClosingProgress {
  met: number;
  total: number;
}

export type ClosingProgressBySection = Record<ClosingSection, ClosingProgress>;

/**
 * WF-21 completion in the team view, split per counter (v2-04: "Cele Grupy 2/3", "Cele 3/3"; with
 * v2-05 maximums "Cele 4/5"). Each applicable check is reported at most once by
 * checkClosingConditions, and an "at most" check only when its maximum is set, so
 * met = total - missing never goes below 0.
 */
export function closingProgressBySection(document: ClosingDocument): ClosingProgressBySection {
  const totals = closingSectionTotals(document.cycle);
  const missingSections = checkClosingConditions(document).missing.map(({ key }) => SECTION_OF_CONDITION[key]);
  const progressOf = (section: ClosingSection): ClosingProgress => {
    const total = totals[section];
    return { met: total - countInSection(missingSections, section), total };
  };
  return { groupGoals: progressOf("groupGoals"), goals: progressOf("goals") };
}
