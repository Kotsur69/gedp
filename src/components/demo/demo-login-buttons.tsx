"use client";

import { useState, useTransition } from "react";
import { DEMO_ROLES, type DemoRole } from "@/server/demo-config";
import { startDemoAction } from "@/server/demo-actions";

export interface DemoLoginButtonsProps {
  readonly startPrimaryLabel: string;
  readonly startingLabel: string;
  readonly orPickRoleLabel: string;
  readonly roles: Readonly<
    Record<DemoRole, { readonly label: string; readonly persona: string; readonly description: string }>
  >;
}

/** Shared transition across primary CTA + 3 role cards prevents duplicate sandbox provisioning on double-click. */
export function DemoLoginButtons({
  startPrimaryLabel,
  startingLabel,
  orPickRoleLabel,
  roles,
}: DemoLoginButtonsProps) {
  const [isPending, startTransition] = useTransition();
  const [pendingRole, setPendingRole] = useState<DemoRole | "primary" | null>(null);

  function launch(role: DemoRole, source: DemoRole | "primary") {
    if (isPending) return;
    setPendingRole(source);
    const formData = new FormData();
    formData.set("role", role);
    if (source === "primary") formData.set("redirectTo", "home");
    startTransition(async () => {
      try {
        await startDemoAction(formData);
      } finally {
        setPendingRole(null);
      }
    });
  }

  return (
    <div className="space-y-5">
      <button
        type="button"
        disabled={isPending}
        onClick={() => launch("employee", "primary")}
        className="min-h-12 w-full cursor-pointer rounded-xl bg-(image:--am-gradient) px-6 text-sm font-semibold tracking-[0.04em] text-on-brand shadow-panel transition-opacity duration-200 hover:opacity-90 disabled:cursor-wait disabled:opacity-60 motion-reduce:transition-none"
      >
        {isPending && pendingRole === "primary" ? startingLabel : startPrimaryLabel}
      </button>

      <div className="flex items-center gap-3 text-xs text-ink-soft" aria-hidden="true">
        <span className="h-px flex-1 bg-line" />
        {orPickRoleLabel}
        <span className="h-px flex-1 bg-line" />
      </div>

      <div className="grid gap-2.5 sm:grid-cols-3">
        {DEMO_ROLES.map((role) => {
          const isThisPending = isPending && pendingRole === role;
          return (
            <button
              key={role}
              type="button"
              disabled={isPending}
              onClick={() => launch(role, role)}
              className="flex w-full cursor-pointer flex-col justify-between rounded-2xl border border-line bg-surface p-3.5 text-left transition-colors duration-150 hover:border-accent hover:bg-accent/5 focus-visible:border-accent disabled:cursor-wait disabled:opacity-60 motion-reduce:transition-none"
            >
              <div>
                <span className="block text-sm font-semibold text-ink">
                  {isThisPending ? startingLabel : roles[role].label}
                </span>
                <span className="mt-0.5 block text-xs font-medium text-accent">{roles[role].persona}</span>
                <span className="mt-2 block text-xs leading-relaxed text-ink-soft">{roles[role].description}</span>
              </div>
            </button>
          );
        })}
      </div>
    </div>
  );
}
