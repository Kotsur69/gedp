"use client";

import { useMemo, useState, useSyncExternalStore, useTransition } from "react";
import Link from "next/link";
import type { DemoRole } from "@/server/demo-config";
import { resetDemoAction, switchDemoRoleAction } from "@/server/demo-actions";

export interface DemoGuideStepItem {
  readonly id: string;
  readonly role: DemoRole;
  readonly href: string;
  readonly title: string;
  readonly description: string;
}

export interface DemoGuideBarLabels {
  readonly regionLabel: string;
  readonly sandboxTag: string;
  readonly ttlNote: string;
  readonly switchRoleLabel: string;
  readonly switching: string;
  readonly guideLabel: string;
  readonly guideHide: string;
  readonly resetButton: string;
  readonly resetting: string;
  readonly resetConfirm: string;
  readonly cancel: string;
  readonly confirm: string;
  readonly guideTitle: string;
  readonly guideSubtitle: string;
  readonly openStep: string;
  readonly markDone: string;
  readonly roleLabels: Readonly<Record<DemoRole, string>>;
  readonly switchAndTry: Readonly<Record<DemoRole, string>>;
}

interface DemoGuideBarProps {
  readonly sandboxId: string;
  readonly currentRole: DemoRole;
  readonly steps: readonly DemoGuideStepItem[];
  readonly labels: DemoGuideBarLabels;
}

const STORAGE_PREFIX = "gedp-demo-tour-v1:";
const TOUR_EVENT = "gedp-demo-tour-change";
const ROLE_ORDER: readonly DemoRole[] = ["employee", "manager", "hr"];

function storageKey(sandboxId: string): string {
  return `${STORAGE_PREFIX}${sandboxId}`;
}

function subscribeTourStorage(onStoreChange: () => void): () => void {
  window.addEventListener("storage", onStoreChange);
  window.addEventListener(TOUR_EVENT, onStoreChange);
  return () => {
    window.removeEventListener("storage", onStoreChange);
    window.removeEventListener(TOUR_EVENT, onStoreChange);
  };
}

function readTourRaw(sandboxId: string): string | null {
  try {
    return window.localStorage.getItem(storageKey(sandboxId));
  } catch {
    return null;
  }
}

function parseCompletedIds(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

export function DemoGuideBar({ sandboxId, currentRole, steps, labels }: DemoGuideBarProps) {
  const [guideOpen, setGuideOpen] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);
  const [isPending, startTransition] = useTransition();
  const [pendingAction, setPendingAction] = useState<DemoRole | "reset" | null>(null);

  const rawProgress = useSyncExternalStore(
    subscribeTourStorage,
    () => readTourRaw(sandboxId),
    () => null,
  );
  const completedSet = useMemo(() => new Set(parseCompletedIds(rawProgress)), [rawProgress]);

  function persistCompleted(next: string[]) {
    try {
      window.localStorage.setItem(storageKey(sandboxId), JSON.stringify(next));
      window.dispatchEvent(new Event(TOUR_EVENT));
    } catch {
      // Ignore storage errors (private browsing / restricted storage).
    }
  }

  function toggleStep(id: string) {
    const next = completedSet.has(id)
      ? [...completedSet].filter((item) => item !== id)
      : [...completedSet, id];
    persistCompleted(next);
  }

  function handleRoleSwitch(role: DemoRole, closeGuide = false) {
    if (role === currentRole || isPending) return;
    if (closeGuide) setGuideOpen(false);
    setPendingAction(role);
    const formData = new FormData();
    formData.set("role", role);
    startTransition(async () => {
      try {
        await switchDemoRoleAction(formData);
      } finally {
        setPendingAction(null);
      }
    });
  }

  function handleReset() {
    if (isPending) return;
    setPendingAction("reset");
    startTransition(async () => {
      try {
        await resetDemoAction();
      } finally {
        setPendingAction(null);
        setConfirmReset(false);
      }
    });
  }

  const doneCount = steps.filter((step) => completedSet.has(step.id)).length;
  const guideButtonText = guideOpen ? labels.guideHide : `${labels.guideLabel} (${doneCount}/${steps.length})`;

  return (
    <aside
      aria-label={labels.regionLabel}
      className="print:hidden border-b border-line bg-surface/85 backdrop-blur-md"
    >
      <div className="mx-auto max-w-6xl px-4 py-2.5 sm:px-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          {/* Left: sandbox badge + 1-click role switcher */}
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <span className="inline-flex items-center gap-1.5 rounded-full border border-brand-magenta/30 bg-accent/10 px-3 py-1 text-xs font-semibold text-accent">
              <span className="size-2 rounded-full bg-brand-orange" aria-hidden="true" />
              {labels.sandboxTag}
            </span>
            <span className="hidden text-xs text-ink-soft md:inline">{labels.ttlNote}</span>

            <div
              role="group"
              aria-label={labels.switchRoleLabel}
              className="inline-flex flex-wrap items-center gap-1 rounded-xl border border-line bg-canvas/80 p-1"
            >
              {ROLE_ORDER.map((role) => {
                const active = role === currentRole;
                const switchingThis = isPending && pendingAction === role;
                return (
                  <button
                    key={role}
                    type="button"
                    disabled={isPending}
                    aria-pressed={active}
                    onClick={() => handleRoleSwitch(role)}
                    className={
                      active
                        ? "min-h-9 rounded-lg bg-(image:--am-gradient) px-3 py-1.5 text-xs font-semibold text-on-brand shadow-sm transition-opacity motion-reduce:transition-none"
                        : "min-h-9 cursor-pointer rounded-lg px-3 py-1.5 text-xs font-semibold text-ink-soft transition-colors duration-150 hover:bg-surface hover:text-ink disabled:cursor-wait disabled:opacity-60 motion-reduce:transition-none"
                    }
                  >
                    {switchingThis ? labels.switching : labels.roleLabels[role]}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Right: walkthrough toggle + reset demo */}
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              aria-expanded={guideOpen}
              aria-controls="demo-walkthrough-panel"
              onClick={() => setGuideOpen((open) => !open)}
              className="inline-flex min-h-10 cursor-pointer items-center gap-2 rounded-xl border border-accent/35 bg-accent/8 px-3.5 py-1.5 text-xs font-semibold text-accent transition-colors duration-150 hover:bg-accent/15 motion-reduce:transition-none"
            >
              <GuideCompassIcon className="size-4 shrink-0" />
              <span>{guideButtonText}</span>
            </button>

            {confirmReset ? (
              <div className="inline-flex items-center gap-1.5 rounded-xl border border-danger/35 bg-danger/8 px-2.5 py-1">
                <span className="text-xs font-semibold text-danger">{labels.resetConfirm}</span>
                <button
                  type="button"
                  disabled={isPending}
                  onClick={handleReset}
                  className="min-h-8 cursor-pointer rounded-lg bg-danger px-2.5 text-xs font-semibold text-on-solid transition-opacity hover:opacity-90 disabled:opacity-60"
                >
                  {isPending && pendingAction === "reset" ? labels.resetting : labels.confirm}
                </button>
                <button
                  type="button"
                  disabled={isPending}
                  onClick={() => setConfirmReset(false)}
                  className="min-h-8 cursor-pointer rounded-lg px-2 text-xs font-semibold text-ink-soft hover:text-ink"
                >
                  {labels.cancel}
                </button>
              </div>
            ) : (
              <button
                type="button"
                disabled={isPending}
                onClick={() => setConfirmReset(true)}
                className="inline-flex min-h-10 cursor-pointer items-center gap-1.5 rounded-xl border border-line bg-surface px-3 py-1.5 text-xs font-semibold text-ink-soft transition-colors duration-150 hover:border-line-strong hover:text-ink disabled:opacity-60 motion-reduce:transition-none"
              >
                <RefreshIcon className="size-3.5 shrink-0" />
                <span>{labels.resetButton}</span>
              </button>
            )}
          </div>
        </div>

        {/* Collapsible 5-step guided walkthrough */}
        {guideOpen && (
          <section
            id="demo-walkthrough-panel"
            aria-labelledby="demo-walkthrough-title"
            className="mt-3 rounded-2xl border border-line bg-surface p-4 shadow-panel sm:p-5"
          >
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <h2 id="demo-walkthrough-title" className="text-sm font-semibold text-ink sm:text-base">
                  {labels.guideTitle}
                </h2>
                <p className="mt-0.5 text-xs leading-relaxed text-ink-soft sm:text-sm">{labels.guideSubtitle}</p>
              </div>
              <button
                type="button"
                onClick={() => setGuideOpen(false)}
                aria-label={labels.guideHide}
                className="inline-flex min-h-9 cursor-pointer items-center rounded-lg px-2.5 text-xs font-semibold text-ink-soft hover:bg-canvas hover:text-ink"
              >
                {labels.guideHide}
              </button>
            </div>

            <ol className="mt-4 grid gap-2.5 lg:grid-cols-5">
              {steps.map((step) => {
                const checked = completedSet.has(step.id);
                const matchesRole = step.role === currentRole;
                return (
                  <li
                    key={step.id}
                    className={`flex flex-col justify-between gap-3 rounded-xl border p-3.5 transition-colors ${
                      checked
                        ? "border-accent/35 bg-accent/6"
                        : "border-line bg-canvas/55"
                    }`}
                  >
                    <div>
                      <div className="flex items-start justify-between gap-2">
                        <span className="inline-block rounded-md border border-line bg-surface px-2 py-0.5 text-[11px] font-semibold text-ink-soft">
                          {labels.roleLabels[step.role]}
                        </span>
                        <label className="-m-2 inline-flex cursor-pointer items-center p-2">
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => toggleStep(step.id)}
                            aria-label={`${labels.markDone}: ${step.title}`}
                            className="size-4 cursor-pointer accent-[var(--color-accent)]"
                          />
                        </label>
                      </div>
                      <h3
                        className={`mt-2 text-xs leading-snug font-semibold ${
                          checked ? "text-ink-soft line-through" : "text-ink"
                        }`}
                      >
                        {step.title}
                      </h3>
                      <p className="mt-1 text-xs leading-relaxed text-ink-soft">{step.description}</p>
                    </div>

                    <div className="pt-1">
                      {matchesRole ? (
                        <Link
                          href={step.href}
                          onClick={() => setGuideOpen(false)}
                          className="inline-flex min-h-8 items-center gap-1 rounded-lg border border-accent/35 bg-surface px-2.5 text-xs font-semibold text-accent transition-colors hover:bg-accent/10"
                        >
                          {labels.openStep}
                          <ArrowRightIcon className="size-3.5 shrink-0" />
                        </Link>
                      ) : (
                        <button
                          type="button"
                          disabled={isPending}
                          onClick={() => handleRoleSwitch(step.role, true)}
                          className="inline-flex min-h-8 cursor-pointer items-center gap-1 rounded-lg bg-(image:--am-gradient) px-2.5 text-xs font-semibold text-on-brand transition-opacity hover:opacity-90 disabled:opacity-60"
                        >
                          {labels.switchAndTry[step.role]}
                        </button>
                      )}
                    </div>
                  </li>
                );
              })}
            </ol>
          </section>
        )}
      </div>
    </aside>
  );
}

function GuideCompassIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" className={className} aria-hidden="true">
      <circle cx="12" cy="12" r="9" />
      <polygon points="15.5 8.5 13.7 13.7 8.5 15.5 10.3 10.3 15.5 8.5" fill="currentColor" stroke="none" />
    </svg>
  );
}

function RefreshIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M3 12a9 9 0 0 1 15.3-6.4L21 8" />
      <path d="M21 3v5h-5" />
      <path d="M21 12a9 9 0 0 1-15.3 6.4L3 16" />
      <path d="M3 21v-5h5" />
    </svg>
  );
}

function ArrowRightIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M5 12h14" />
      <path d="m13 6 6 6-6 6" />
    </svg>
  );
}
