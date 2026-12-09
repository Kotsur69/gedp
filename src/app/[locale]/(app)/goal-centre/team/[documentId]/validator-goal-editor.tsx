"use client";

import { createContext, use, useState, type ReactNode } from "react";
import { useTranslations } from "next-intl";
import { PencilIcon, PlusIcon } from "@/components/shell/icons";
import type { DevelopmentGoalContext } from "@/domain/development-goal";
import type { GoalEditor } from "@/domain/hr-correction";
import type { PerformanceGoalContext } from "@/domain/performance-goal";
import { DevelopmentGoalDialog } from "../../development/development-goal-dialog";
import type { DevelopmentGoalItem } from "../../development/goal-format";
import type { PerformanceGoalItem } from "../../performance/goal-format";
import { PerformanceGoalDialog, type DialogTarget } from "../../performance/performance-goal-dialog";

// WF-04 / v2-13 / v2-16: N+1 changes the employee's goals. The review rows stay server-rendered;
// each gets an edit button that opens the Part 2 / Part 3 goal window in validator mode, and each
// part gets its add button ("Dodaj cel wydajnościowy" v2-13, "Dodaj cel rozwojowy" v2-16). In the
// window N+1 changes content and may cancel a performance goal ("Anuluj cel"); a goal's state never
// changes otherwise. Performance goal changes stay pending until "Wyślij zmiany do pracownika"
// (status panel); development goal changes apply at once (O1). The server re-checks every rule.
// HR-07 / v2-17 reuse the same editors with editor="hr" (HR panel): HR adds, corrects, cancels and
// deletes in any status, and every window also asks for the correction reason.

// `canChange` is true because the page renders an editor only when the workflow says the validator
// may edit (HR: always). `wasSent` decides HR's "Anuluj cel" vs "Usuń cel"; N+1 only ever cancels.

/** Opens the goal window of the nearest editor: a new goal or an existing one in edit mode. */
type OpenGoal = (target: { kind: "create" } | { kind: "edit"; goalId: number }) => void;

const OpenGoalContext = createContext<OpenGoal | null>(null);

type EditorProps<Goal, Context> = {
  documentId: number;
  goals: readonly Goal[];
  context: Context;
  /** "validator" (WF-04, default) or "hr" (HR-07: the windows also ask for the correction reason). */
  editor?: Exclude<GoalEditor, "owner">;
  /** v2-17, HR: the document has been sent (cancel), else a goal is deleted. */
  wasSent?: boolean;
  children: ReactNode;
};

/** Same look as the owner's list notice: a draft is a state to act on, not an error. */
const DRAFT_NOTICE_CLASSES = "mt-3 max-w-2xl rounded-xl bg-notice-surface px-4 py-3 text-sm font-semibold text-notice";
/** The window closes first and focus returns to its opener; the notice follows, so it is read after it. */
const DRAFT_NOTICE_DELAY_MS = 150;

/** v2-13 / v2-16: why N+1's new goal stayed a draft, cleared when the next goal window opens. */
function useDraftNotice() {
  const [draftNotice, setDraftNotice] = useState<string | null>(null);
  return {
    clear: () => setDraftNotice(null),
    show: (notice: string) => window.setTimeout(() => setDraftNotice(notice), DRAFT_NOTICE_DELAY_MS),
    // Always rendered, so screen readers announce new text.
    element: (
      <p role="status" className={draftNotice ? DRAFT_NOTICE_CLASSES : "sr-only"}>
        {draftNotice}
      </p>
    ),
  };
}

export function PerformanceGoalEditor({
  documentId,
  goals,
  context,
  editor = "validator",
  wasSent = true,
  children,
}: EditorProps<PerformanceGoalItem, PerformanceGoalContext>) {
  const [target, setTarget] = useState<DialogTarget | null>(null);
  const draftNotice = useDraftNotice();
  const open: OpenGoal = (next) => {
    draftNotice.clear();
    setTarget(next);
  };
  return (
    <OpenGoalContext value={open}>
      {children}
      {draftNotice.element}
      <PerformanceGoalDialog
        target={target}
        goals={goals}
        context={context}
        documentId={documentId}
        canChange
        wasSent={wasSent}
        editor={editor}
        onDraftSaved={draftNotice.show}
        onClosed={() => setTarget(null)}
      />
    </OpenGoalContext>
  );
}

export function DevelopmentGoalEditor({
  documentId,
  goals,
  context,
  editor = "validator",
  wasSent = true,
  children,
}: EditorProps<DevelopmentGoalItem, DevelopmentGoalContext>) {
  const [target, setTarget] = useState<DialogTarget | null>(null);
  const draftNotice = useDraftNotice();
  const open: OpenGoal = (next) => {
    draftNotice.clear();
    setTarget(next);
  };
  return (
    <OpenGoalContext value={open}>
      {children}
      {draftNotice.element}
      <DevelopmentGoalDialog
        target={target}
        goals={goals}
        context={context}
        documentId={documentId}
        canChange
        wasSent={wasSent}
        editor={editor}
        onDraftSaved={draftNotice.show}
        onClosed={() => setTarget(null)}
      />
    </OpenGoalContext>
  );
}

function useOpenGoal(caller: string): OpenGoal {
  const openGoal = use(OpenGoalContext);
  if (!openGoal) throw new Error(`${caller} must be rendered inside a goal editor`);
  return openGoal;
}

/** Pencil on a review row; opens the goal window of the nearest editor above it. */
export function EditGoalButton({ goalId, title }: { goalId: number; title: string }) {
  const openGoal = useOpenGoal("EditGoalButton");
  const t = useTranslations("team");
  const label = t("editGoal", { title });
  return (
    <button
      type="button"
      onClick={() => openGoal({ kind: "edit", goalId })}
      aria-label={label}
      title={label}
      aria-haspopup="dialog"
      className="flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-xl text-ink-soft transition-colors duration-200 hover:bg-accent/10 hover:text-accent focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-accent motion-reduce:transition-none"
    >
      <PencilIcon className="size-4" />
    </button>
  );
}

/**
 * Under N+1's rows of one part; opens a new goal in the nearest editor. v2-13 "Dodaj cel
 * wydajnościowy" (a pending change), v2-16 "Dodaj cel rozwojowy" (applied at once).
 */
export function AddGoalButton({ label }: { label: string }) {
  const openGoal = useOpenGoal("AddGoalButton");
  return (
    <button
      type="button"
      onClick={() => openGoal({ kind: "create" })}
      aria-haspopup="dialog"
      className="inline-flex min-h-11 cursor-pointer items-center gap-2 rounded-xl border border-line-strong bg-surface px-4 font-semibold text-ink transition duration-200 hover:border-accent hover:text-accent focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-accent motion-reduce:transition-none"
    >
      <PlusIcon className="size-5" />
      {label}
    </button>
  );
}
