import "server-only";
import { createHash, randomBytes } from "node:crypto";
import { cache } from "react";
import { cookies } from "next/headers";
import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import { db } from "@/server/db";
import { writeRevision } from "@/server/document-revisions";
import {
  DEMO_AMEI_PREFIX,
  DEMO_EVICT_IDLE_MS,
  DEMO_MAX_ACTIVE_SANDBOXES,
  DEMO_SANDBOX_COOKIE,
  DEMO_SANDBOX_SLIDE_INTERVAL_MS,
  DEMO_SANDBOX_TTL_MS,
  isDemoMode,
  type DemoRole,
} from "@/server/demo-config";

export interface ActiveDemoSandbox {
  readonly id: string;
  readonly employeeId: number;
  readonly peerId: number;
  readonly managerId: number;
  readonly hrId: number;
  readonly expiresAt: Date;
  readonly allIds: readonly number[];
}

export class DemoCapacityError extends Error {
  constructor() {
    super("Demo sandbox capacity reached");
    this.name = "DemoCapacityError";
  }
}

// Advisory lock key for serialising demo sandbox capacity check + eviction + creation
// (hierarchy.ts uses 2027_0001, import pipeline uses 2027_0002).
const DEMO_SANDBOX_LOCK_KEY = 2027_0099;
const PURGE_BATCH_LIMIT = 25;
const MAX_PURGE_BATCHES = 10;
const TX_TIMEOUT_MS = 30_000;

export function generateSandboxToken(): string {
  return randomBytes(32).toString("base64url");
}

export function hashSandboxToken(rawToken: string): string {
  return createHash("sha256").update(rawToken).digest("hex");
}

export function employeeIdForDemoRole(sandbox: ActiveDemoSandbox, role: DemoRole): number {
  switch (role) {
    case "employee":
      return sandbox.employeeId;
    case "manager":
      return sandbox.managerId;
    case "hr":
      return sandbox.hrId;
  }
}

export function demoRoleForEmployee(sandbox: ActiveDemoSandbox, employeeId: number): DemoRole | null {
  if (employeeId === sandbox.employeeId) return "employee";
  if (employeeId === sandbox.managerId) return "manager";
  if (employeeId === sandbox.hrId) return "hr";
  return null;
}

function toActive(row: {
  id: string;
  employeeId: number;
  peerId: number;
  managerId: number;
  hrId: number;
  expiresAt: Date;
}): ActiveDemoSandbox {
  return {
    id: row.id,
    employeeId: row.employeeId,
    peerId: row.peerId,
    managerId: row.managerId,
    hrId: row.hrId,
    expiresAt: row.expiresAt,
    allIds: [row.employeeId, row.peerId, row.managerId, row.hrId],
  };
}

/** Calls the scoped SECURITY DEFINER cleanup function for all expired sandboxes (drains bounded batches). */
export async function purgeExpiredDemoSandboxes(client: Pick<PrismaClient, "$queryRaw"> = db()): Promise<number> {
  let total = 0;
  for (let i = 0; i < MAX_PURGE_BATCHES; i += 1) {
    const rows = await client.$queryRaw<Array<{ count: number }>>`SELECT public.purge_expired_demo_sandboxes() AS count`;
    const batch = Number(rows[0]?.count ?? 0);
    total += batch;
    if (batch < PURGE_BATCH_LIMIT) break;
  }
  return total;
}

/** Calls the scoped SECURITY DEFINER cleanup function for one specific sandbox id. */
export async function purgeDemoSandbox(
  sandboxId: string,
  client: Pick<PrismaClient, "$queryRaw"> = db(),
): Promise<boolean> {
  const rows = await client.$queryRaw<Array<{ purged: boolean }>>`SELECT public.purge_demo_sandbox(${sandboxId}::uuid) AS purged`;
  return rows[0]?.purged === true;
}

/** Looks up a valid, unexpired sandbox by raw cookie token and slides idle expiry when due. */
export async function findSandboxByToken(
  client: PrismaClient,
  rawToken: string | undefined,
): Promise<ActiveDemoSandbox | null> {
  if (!rawToken || rawToken.length < 16 || rawToken.length > 200) return null;
  const now = new Date();
  const row = await client.demoSandbox.findUnique({
    where: { tokenHash: hashSandboxToken(rawToken) },
    select: { id: true, employeeId: true, peerId: true, managerId: true, hrId: true, lastActiveAt: true, expiresAt: true },
  });
  if (!row || row.expiresAt <= now) return null;

  // Slide idle expiry synchronously at most once per 5 minutes so serverless runtimes never drop the write.
  if (now.getTime() - row.lastActiveAt.getTime() >= DEMO_SANDBOX_SLIDE_INTERVAL_MS) {
    const nextExpires = new Date(now.getTime() + DEMO_SANDBOX_TTL_MS);
    try {
      await client.demoSandbox.update({
        where: { id: row.id },
        data: { lastActiveAt: now, expiresAt: nextExpires },
      });
      return toActive({ ...row, expiresAt: nextExpires });
    } catch (error: unknown) {
      const name = error instanceof Error ? error.name : typeof error;
      console.error(`[demo] failed to slide sandbox TTL: ${name}`);
    }
  }
  return toActive(row);
}

/** Request-deduplicated lookup of the active demo sandbox from the current cookie. */
export const getActiveDemoSandbox = cache(async (): Promise<ActiveDemoSandbox | null> => {
  if (!isDemoMode()) return null;
  const store = await cookies();
  return findSandboxByToken(db(), store.get(DEMO_SANDBOX_COOKIE)?.value);
});

/**
 * Seeds a fresh, self-contained demo sandbox for one visitor under an advisory lock:
 *  - Piotr Kowalski (N+1 Manager)
 *  - Anna Nowak (Employee — ready to fill 2027 goals, plus completed 2026 document & starter CV)
 *  - Tomasz Zieliński (Peer Direct Report — 2027 document already in DO_WALIDACJI for N+1 testing)
 *  - Katarzyna Wiśniewska (HR Admin — full view + HR corrections on sandbox documents)
 */
export async function createDemoSandbox(
  client: PrismaClient = db(),
): Promise<{ rawToken: string; sandbox: ActiveDemoSandbox }> {
  const rawToken = generateSandboxToken();
  const tokenHash = hashSandboxToken(rawToken);
  const shortHex = randomBytes(4).toString("hex").toUpperCase();
  const suffix = shortHex.toLowerCase();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + DEMO_SANDBOX_TTL_MS);

  const sandbox = await client.$transaction(
    async (tx) => {
      // Serialize capacity enforcement, eviction, and creation so concurrent bursts cannot exceed the cap.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${DEMO_SANDBOX_LOCK_KEY})`;
      await purgeExpiredDemoSandboxes(tx);

      const activeCount = await tx.demoSandbox.count({ where: { expiresAt: { gt: now } } });
      if (activeCount >= DEMO_MAX_ACTIVE_SANDBOXES) {
        const idleCutoff = new Date(now.getTime() - DEMO_EVICT_IDLE_MS);
        const oldestIdle = await tx.demoSandbox.findFirst({
          where: { lastActiveAt: { lte: idleCutoff } },
          orderBy: { lastActiveAt: "asc" },
          select: { id: true },
        });
        if (!oldestIdle) throw new DemoCapacityError();
        const evicted = await purgeDemoSandbox(oldestIdle.id, tx);
        if (!evicted) throw new DemoCapacityError();
      }

      const manager = await tx.employee.create({
        data: {
          amei: `${DEMO_AMEI_PREFIX}${shortHex}M`,
          email: `piotr.kowalski.${suffix}@demo.gedp.local`,
          firstName: "Piotr",
          lastName: "Kowalski",
          managerId: null,
          department: "Operacje",
          position: "Kierownik zespołu / Team Manager",
          location: "Kraków",
          isWhiteCollar: true,
          isActive: true,
          isHrAdmin: false,
          isDemo: true,
        },
        select: { id: true },
      });

      const employee = await tx.employee.create({
        data: {
          amei: `${DEMO_AMEI_PREFIX}${shortHex}E`,
          email: `anna.nowak.${suffix}@demo.gedp.local`,
          firstName: "Anna",
          lastName: "Nowak",
          managerId: manager.id,
          department: "Operacje",
          position: "Starszy specjalista / Senior Specialist",
          location: "Kraków",
          isWhiteCollar: true,
          isActive: true,
          isHrAdmin: false,
          isDemo: true,
        },
        select: { id: true },
      });

      const peer = await tx.employee.create({
        data: {
          amei: `${DEMO_AMEI_PREFIX}${shortHex}P`,
          email: `tomasz.zielinski.${suffix}@demo.gedp.local`,
          firstName: "Tomasz",
          lastName: "Zieliński",
          managerId: manager.id,
          department: "Operacje",
          position: "Specjalista / Specialist",
          location: "Kraków",
          isWhiteCollar: true,
          isActive: true,
          isHrAdmin: false,
          isDemo: true,
        },
        select: { id: true },
      });

      const hr = await tx.employee.create({
        data: {
          amei: `${DEMO_AMEI_PREFIX}${shortHex}H`,
          email: `katarzyna.wisniewska.${suffix}@demo.gedp.local`,
          firstName: "Katarzyna",
          lastName: "Wiśniewska",
          managerId: null,
          department: "HR",
          position: "HR Business Partner",
          location: "Kraków",
          isWhiteCollar: true,
          isActive: true,
          isHrAdmin: true,
          isDemo: true,
        },
        select: { id: true },
      });

      // Local closure rows only: O(1) insert, zero contention with the main org hierarchy.
      await tx.employeeHierarchy.createMany({
        data: [
          { ancestorId: manager.id, descendantId: manager.id, depth: 0 },
          { ancestorId: employee.id, descendantId: employee.id, depth: 0 },
          { ancestorId: peer.id, descendantId: peer.id, depth: 0 },
          { ancestorId: hr.id, descendantId: hr.id, depth: 0 },
          { ancestorId: manager.id, descendantId: employee.id, depth: 1 },
          { ancestorId: manager.id, descendantId: peer.id, depth: 1 },
        ],
      });

      // Mark latest start announcement as already seen so the demo opens cleanly on the Dashboard.
      const latestAnnouncement = await tx.contentBlock.findFirst({
        where: { key: "KOMUNIKAT_STARTOWY", publishedAt: { not: null } },
        orderBy: { version: "desc" },
        select: { version: true },
      });
      if (latestAnnouncement) {
        await tx.announcementSeen.createMany({
          data: [employee.id, peer.id, manager.id, hr.id].map((employeeId) => ({
            employeeId,
            contentVersion: latestAnnouncement.version,
          })),
        });
      }

      await seedSandboxDocuments(tx, { employeeId: employee.id, peerId: peer.id, managerId: manager.id });
      await seedSandboxCv(tx, employee.id);

      const created = await tx.demoSandbox.create({
        data: {
          tokenHash,
          employeeId: employee.id,
          peerId: peer.id,
          managerId: manager.id,
          hrId: hr.id,
          lastActiveAt: now,
          expiresAt,
        },
        select: { id: true, employeeId: true, peerId: true, managerId: true, hrId: true, expiresAt: true },
      });

      return toActive(created);
    },
    { timeout: TX_TIMEOUT_MS },
  );

  return { rawToken, sandbox };
}

type Tx = Prisma.TransactionClient;

async function seedSandboxDocuments(
  tx: Tx,
  ids: { employeeId: number; peerId: number; managerId: number },
): Promise<void> {
  const [openCycle, previousCycle] = await Promise.all([
    tx.cycle.findFirst({ where: { status: "OTWARTY" }, orderBy: { year: "desc" }, select: { id: true, year: true } }),
    tx.cycle.findFirst({ where: { status: "ZAMKNIETY" }, orderBy: { year: "desc" }, select: { id: true, year: true } }),
  ]);

  if (previousCycle) {
    const [templates, targetTypes, area, competency] = await Promise.all([
      tx.groupGoalTemplate.findMany({ where: { cycleId: previousCycle.id }, orderBy: { sortOrder: "asc" } }),
      tx.targetType.findMany({ where: { cycleId: previousCycle.id } }),
      tx.developmentArea.findFirst({ where: { cycleId: previousCycle.id, isActive: true } }),
      tx.competency.findFirst({ where: { cycleId: previousCycle.id, isActive: true } }),
    ]);
    const targetByCode = new Map(targetTypes.map((t) => [t.code, t.id]));
    const docPrev = await tx.gedpDocument.create({
      data: {
        employeeId: ids.employeeId,
        cycleId: previousCycle.id,
        status: "ZATWIERDZONY",
        validatorId: ids.managerId,
      },
      select: { id: true },
    });
    if (templates.length > 0) {
      await tx.groupGoalAck.createMany({
        data: templates.map((t) => ({
          documentId: docPrev.id,
          templateId: t.id,
          hsCommitment:
            t.type === "BHP"
              ? "Zgłaszam potencjalne zagrożenia BHP tego samego dnia i wspieram bezpieczne praktyki w zespole."
              : null,
        })),
      });
    }
    const y = previousCycle.year;
    await tx.performanceGoal.createMany({
      data: [
        {
          documentId: docPrev.id,
          title: "Skrócenie czasu realizacji zamówień / Lead-time reduction",
          description: "Usprawnienie harmonogramowania i skrócenie średniego czasu realizacji o 10%.",
          measures: "Średni czas realizacji (dni robocze) w raporcie miesięcznym",
          targetTypeId: targetByCode.get("PROCENT") ?? null,
          targetValue: "10",
          startDate: new Date(`${y}-01-15`),
          dueDate: new Date(`${y}-12-15`),
          progress: 100,
          weight: 40,
          state: "W_PLANIE",
        },
        {
          documentId: docPrev.id,
          title: "Optymalizacja kosztów operacyjnych / Operating cost optimization",
          description: "Redukcja strat procesowych i kosztów zużycia energii w obszarze operacji.",
          measures: "Roczne oszczędności zweryfikowane przez controlling (EUR)",
          targetTypeId: targetByCode.get("EURO") ?? null,
          targetValue: "35000",
          startDate: new Date(`${y}-02-01`),
          dueDate: new Date(`${y}-12-31`),
          progress: 100,
          weight: 35,
          state: "W_PLANIE",
        },
        {
          documentId: docPrev.id,
          title: "Automatyzacja raportowania KPI / KPI reporting automation",
          description: "Wdrożenie automatycznego raportu tygodniowego zastępującego ręczne arkusze.",
          measures: "Raport produkcyjny działający bez błędów przez 2 kwartały",
          targetTypeId: targetByCode.get("TEKST") ?? null,
          targetValue: "Dashboard wdrożony i przekazany zespołowi",
          startDate: new Date(`${y}-03-01`),
          dueDate: new Date(`${y}-11-30`),
          progress: 75,
          weight: 25,
          state: "W_PLANIE",
        },
      ],
    });
    if (area) {
      await tx.developmentGoal.create({
        data: {
          documentId: docPrev.id,
          developmentAreaId: area.id,
          competencyId: competency?.id ?? null,
          actionTitle: "Szkolenie z analizy danych i wizualizacji KPI / Data analytics workshop",
          actionDescription: "Ukończenie warsztatu praktycznego i wdrożenie standardu dashboardów w zespole.",
          startDate: new Date(`${y}-04-01`),
          endDate: new Date(`${y}-10-31`),
          progress: 100,
          state: "W_PLANIE",
        },
      });
    }
    await tx.documentStatusHistory.createMany({
      data: [
        { documentId: docPrev.id, fromStatus: null, toStatus: "SZKIC", authorId: ids.employeeId },
        { documentId: docPrev.id, fromStatus: "SZKIC", toStatus: "DO_WALIDACJI", authorId: ids.employeeId },
        { documentId: docPrev.id, fromStatus: "DO_WALIDACJI", toStatus: "ZATWIERDZONY", authorId: ids.managerId },
      ],
    });
    await writeRevision(tx, { documentId: docPrev.id, kind: "APPROVED", authorId: ids.managerId });
    await tx.rating.create({
      data: {
        documentId: docPrev.id,
        performanceRating: 4,
        performanceComment: "Bardzo dobra realizacja celów rocznych i inicjatywa w automatyzacji raportowania.",
        potentialRating: 4,
        potentialComment: "Gotowość do przejęcia szerszego zakresu projektowego w kolejnym cyklu.",
        noRating: false,
        ratedById: ids.managerId,
      },
    });
  }

  if (openCycle) {
    const [templates, targetTypes, area, competency] = await Promise.all([
      tx.groupGoalTemplate.findMany({ where: { cycleId: openCycle.id }, orderBy: { sortOrder: "asc" } }),
      tx.targetType.findMany({ where: { cycleId: openCycle.id } }),
      tx.developmentArea.findFirst({ where: { cycleId: openCycle.id, isActive: true } }),
      tx.competency.findFirst({ where: { cycleId: openCycle.id, isActive: true } }),
    ]);
    const targetByCode = new Map(targetTypes.map((t) => [t.code, t.id]));
    const y = openCycle.year;

    const peerDoc = await tx.gedpDocument.create({
      data: {
        employeeId: ids.peerId,
        cycleId: openCycle.id,
        status: "DO_WALIDACJI",
        validatorId: ids.managerId,
      },
      select: { id: true },
    });
    if (templates.length > 0) {
      await tx.groupGoalAck.createMany({
        data: templates.map((t) => ({
          documentId: peerDoc.id,
          templateId: t.id,
          hsCommitment:
            t.type === "BHP"
              ? "Prowadzę comiesięczny przegląd bezpieczeństwa stanowisk i reaguję na każdą nieprawidłowość."
              : null,
        })),
      });
    }
    await tx.performanceGoal.createMany({
      data: [
        {
          documentId: peerDoc.id,
          title: "Podniesienie terminowości dostaw (OTIF) / Improve on-time delivery",
          description: "Osiągnięcie poziomu OTIF min. 96% poprzez lepszą koordynację z logistyką.",
          measures: "Wskaźnik OTIF (%) raportowany co miesiąc",
          targetTypeId: targetByCode.get("PROCENT") ?? null,
          targetValue: "96",
          startDate: new Date(`${y}-01-15`),
          dueDate: new Date(`${y}-12-15`),
          progress: 25,
          weight: 60,
          state: "W_PLANIE",
        },
        {
          documentId: peerDoc.id,
          title: "Redukcja reklamacji jakościowych / Quality claims reduction",
          description: "Wdrożenie listy kontrolnej przed wysyłką i analiza przyczyn źródłowych (RCA).",
          measures: "Liczba reklamacji w roku",
          targetTypeId: targetByCode.get("LICZBA") ?? null,
          targetValue: "8",
          startDate: new Date(`${y}-02-01`),
          dueDate: new Date(`${y}-12-20`),
          progress: 0,
          weight: 40,
          state: "W_PLANIE",
        },
      ],
    });
    if (area) {
      await tx.developmentGoal.create({
        data: {
          documentId: peerDoc.id,
          developmentAreaId: area.id,
          competencyId: competency?.id ?? null,
          actionTitle: "Certyfikacja Lean Six Sigma Green Belt",
          actionDescription: "Ukończenie kursu i poprowadzenie jednego projektu usprawniającego w zespole.",
          startDate: new Date(`${y}-03-01`),
          endDate: new Date(`${y}-11-30`),
          progress: 0,
          state: "W_PLANIE",
        },
      });
    }
    await tx.documentStatusHistory.createMany({
      data: [
        { documentId: peerDoc.id, fromStatus: null, toStatus: "SZKIC", authorId: ids.peerId },
        { documentId: peerDoc.id, fromStatus: "SZKIC", toStatus: "DO_WALIDACJI", authorId: ids.peerId },
      ],
    });
    await writeRevision(tx, { documentId: peerDoc.id, kind: "SENT", authorId: ids.peerId });
  }
}

async function seedSandboxCv(tx: Tx, employeeId: number): Promise<void> {
  await tx.employeeProfile.create({
    data: {
      employeeId,
      summary:
        "Specjalistka ds. operacji i optymalizacji procesów z 6-letnim doświadczeniem w analizie KPI i projektach ciągłego doskonalenia.",
    },
  });
  await tx.cvExperience.create({
    data: {
      employeeId,
      sortOrder: 1,
      company: "Demo Industrial Group",
      position: "Starszy specjalista ds. operacji / Senior Operations Specialist",
      location: "Kraków",
      fromDate: new Date("2022-03-01"),
      isCurrent: true,
      description: "Koordynacja wskaźników operacyjnych, automatyzacja raportowania oraz projekty redukcji kosztów.",
    },
  });
  await tx.cvEducation.create({
    data: {
      employeeId,
      sortOrder: 1,
      school: "AGH University of Krakow",
      degree: "M.Sc.",
      field: "Management & Production Engineering",
      fromDate: new Date("2015-10-01"),
      toDate: new Date("2020-06-30"),
    },
  });
  await tx.cvLanguage.createMany({
    data: [
      { employeeId, sortOrder: 1, language: "Polski / Polish", level: "NATIVE" },
      { employeeId, sortOrder: 2, language: "Angielski / English", level: "C1" },
    ],
  });
}
