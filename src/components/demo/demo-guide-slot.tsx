import { Suspense } from "react";
import { getTranslations } from "next-intl/server";
import { DemoGuideBar, type DemoGuideStepItem } from "@/components/demo/demo-guide-bar";
import { getAccess } from "@/server/current-employee";
import { isDemoMode } from "@/server/demo-config";
import { demoRoleForEmployee, getActiveDemoSandbox } from "@/server/demo-sandbox";

/** Renders the interactive Demo Guide Bar only when DEMO_MODE=true and a sandbox is active. */
export function DemoGuideSlot() {
  if (!isDemoMode()) return null;
  return (
    <Suspense fallback={null}>
      <LoadedDemoGuideBar />
    </Suspense>
  );
}

async function LoadedDemoGuideBar() {
  const [access, sandbox, tDemo, tCommon] = await Promise.all([
    getAccess(),
    getActiveDemoSandbox(),
    getTranslations("demo"),
    getTranslations("common"),
  ]);
  if (access.kind !== "ok" || !sandbox) return null;
  const currentRole = demoRoleForEmployee(sandbox, access.employee.id);
  if (!currentRole) return null;

  const steps: DemoGuideStepItem[] = [
    {
      id: "setGoals",
      role: "employee",
      href: "/goal-centre",
      title: tDemo("guide.steps.setGoals.title"),
      description: tDemo("guide.steps.setGoals.description"),
    },
    {
      id: "submitGoals",
      role: "employee",
      href: "/goal-centre",
      title: tDemo("guide.steps.submitGoals.title"),
      description: tDemo("guide.steps.submitGoals.description"),
    },
    {
      id: "validateAsN1",
      role: "manager",
      href: "/goal-centre/team",
      title: tDemo("guide.steps.validateAsN1.title"),
      description: tDemo("guide.steps.validateAsN1.description"),
    },
    {
      id: "documentAndCv",
      role: "employee",
      href: "/document",
      title: tDemo("guide.steps.documentAndCv.title"),
      description: tDemo("guide.steps.documentAndCv.description"),
    },
    {
      id: "exploreHr",
      role: "hr",
      href: "/admin",
      title: tDemo("guide.steps.exploreHr.title"),
      description: tDemo("guide.steps.exploreHr.description"),
    },
  ];

  const roleLabels = {
    employee: tDemo("roles.employee.label"),
    manager: tDemo("roles.manager.label"),
    hr: tDemo("roles.hr.label"),
  } as const;

  return (
    <DemoGuideBar
      key={sandbox.id}
      sandboxId={sandbox.id}
      currentRole={currentRole}
      steps={steps}
      labels={{
        regionLabel: tDemo("bar.regionLabel"),
        sandboxTag: tDemo("bar.sandboxTag"),
        ttlNote: tDemo("bar.ttlNote"),
        switchRoleLabel: tDemo("bar.switchRoleLabel"),
        switching: tDemo("bar.switching"),
        guideLabel: tDemo("bar.guideLabel"),
        guideHide: tDemo("bar.guideHide"),
        resetButton: tDemo("bar.resetButton"),
        resetting: tDemo("bar.resetting"),
        resetConfirm: tDemo("bar.resetConfirm"),
        cancel: tCommon("cancel"),
        confirm: tCommon("confirm"),
        guideTitle: tDemo("guide.title"),
        guideSubtitle: tDemo("guide.subtitle"),
        openStep: tDemo("guide.openStep"),
        markDone: tDemo("guide.markDone"),
        roleLabels,
        switchAndTry: {
          employee: tDemo("guide.switchAndTry", { role: roleLabels.employee }),
          manager: tDemo("guide.switchAndTry", { role: roleLabels.manager }),
          hr: tDemo("guide.switchAndTry", { role: roleLabels.hr }),
        },
      }}
    />
  );
}
