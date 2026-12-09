import { assertSyntheticPeople, inTransaction, withClient, type Person } from "./workflow-data";

// Test data and checks for tests/e2e/team-goal.spec.ts (v2-15), on the same guarded connection as
// workflow-data.ts: only synthetic seed people (AM000xxxx, @example.com) are ever written.

/**
 * WF-09 substitute validator: `validator` (or nobody) validates `person` in addition to their N+1.
 * The seed has no N+1 with three leaf reports, so the scenario's third person is validated this
 * way - "the people N+1 validates" includes them, as the permission module says.
 */
export async function setValidatorOverride(person: Person, validator: Person | null): Promise<void> {
  await inTransaction(async (client) => {
    await assertSyntheticPeople(client, validator ? [person.id, validator.id] : [person.id]);
    await client.query(`UPDATE employee SET validator_override_id = $2, updated_at = now() WHERE id = $1`, [
      person.id,
      validator?.id ?? null,
    ]);
  });
}

export interface TeamGoalCopyRow {
  employeeId: number;
  changedByManager: boolean;
  cascadeGroupId: string;
  weight: number | null;
}

/** Every copy of the team goal titled `title` in the open cycle, by employee. */
export async function teamGoalCopies(title: string): Promise<TeamGoalCopyRow[]> {
  return withClient(async (client) => {
    const result = await client.query<TeamGoalCopyRow>(
      `SELECT d.employee_id AS "employeeId", g.changed_by_manager AS "changedByManager",
              g.cascade_group_id::text AS "cascadeGroupId", g.weight
         FROM performance_goal g JOIN gedp_document d ON d.id = g.document_id JOIN cycle c ON c.id = d.cycle_id
        WHERE c.status = 'OTWARTY' AND g.title = $1 AND g.cascade_group_id IS NOT NULL
        ORDER BY d.employee_id`,
      [title],
    );
    return result.rows;
  });
}

/** Recipients of the N5 mails queued for one assignment (the dedupe key names the group). */
export async function teamGoalMailRecipients(cascadeGroupId: string): Promise<number[]> {
  return withClient(async (client) => {
    const result = await client.query<{ id: number }>(
      `SELECT recipient_employee_id AS id FROM notification_outbox
        WHERE kind = 'n5.teamGoal' AND dedupe_key LIKE 'n5:' || $1 || ':%'
        ORDER BY recipient_employee_id`,
      [cascadeGroupId],
    );
    return result.rows.map((row) => row.id);
  });
}
