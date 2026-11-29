import type {
  CommandId,
  FleetId,
  FleetRoleId,
  MessageId,
  OrchestrationV2StoredEvent,
  ThreadId,
} from "@t3tools/contracts";
import { assignmentTaskHash } from "./assignmentTaskHash.ts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

interface FleetDispatchIntent {
  readonly commandId: CommandId;
  readonly messageId: MessageId;
  readonly fleetId: FleetId;
  readonly coordinatorEpoch: number;
  readonly workerRoleId: FleetRoleId;
  readonly generation: number;
  readonly wakeLeader: boolean;
}

export const CurrentFleetDispatch = Context.Reference<FleetDispatchIntent | undefined>(
  "t3/fleet/CurrentFleetDispatch",
  { defaultValue: () => undefined },
);

export const recordFleetAssignments = Effect.fn("FleetAssignments.record")(function* (
  sql: SqlClient.SqlClient,
  events: readonly OrchestrationV2StoredEvent[],
  intent?: FleetDispatchIntent,
) {
  let accepted = false;
  for (const { event } of events) {
    if (event.type !== "message.updated") continue;
    const message = event.payload;
    if (
      message.role !== "user" ||
      message.createdBy !== "agent" ||
      message.creationSource !== "mcp" ||
      message.senderThreadId === undefined ||
      message.runId === null ||
      message.senderThreadId === message.threadId
    )
      continue;
    // The run's original input identifies an assignment; steering only joins existing work.
    const expected = message.id === intent?.messageId ? intent : undefined;
    const rows = yield* sql`
      INSERT INTO fleet_assignments (message_id, fleet_id, leader_thread_id, worker_thread_id, worker_run_id, worker_name, assigned_at, wake_requested, original_task_hash)
      SELECT ${message.id}, fleet.fleet_id, leader.thread_id, worker.thread_id, run.run_id,
             json_extract(worker_role.value, '$.name'), run.requested_at, ${expected?.wakeLeader ? 1 : 0}, ${assignmentTaskHash(message.text)}
      FROM fleet_thread_bindings leader
      JOIN fleet_thread_bindings worker ON worker.fleet_id = leader.fleet_id
      JOIN fleet_registry fleet ON fleet.fleet_id = leader.fleet_id
      JOIN orchestration_v2_projection_runs run ON run.run_id = ${message.runId}
      JOIN json_each(fleet.payload_json, '$.roles') leader_role
        ON json_extract(leader_role.value, '$.id') = leader.role_id
      JOIN json_each(fleet.payload_json, '$.roles') worker_role
        ON json_extract(worker_role.value, '$.id') = worker.role_id
      WHERE leader.thread_id = ${message.senderThreadId} AND worker.thread_id = ${message.threadId}
        AND run.thread_id = worker.thread_id AND json_extract(run.payload_json, '$.userMessageId') = ${message.id}
        AND json_extract(fleet.payload_json, '$.lifecycle') = 'active'
        AND json_extract(leader_role.value, '$.kind') = 'coordinator'
        AND json_extract(leader_role.value, '$.lifecycle') = 'active'
        AND json_extract(worker_role.value, '$.kind') = 'worker'
        AND json_extract(worker_role.value, '$.lifecycle') = 'active'
        ${
          expected === undefined
            ? sql` `
            : sql`
          AND fleet.fleet_id = ${expected.fleetId}
          AND worker.role_id = ${expected.workerRoleId}
          AND EXISTS (SELECT 1 FROM fleet_current_leaders current
                      JOIN orchestration_v2_projection_threads t ON t.thread_id = current.thread_id
                      WHERE current.fleet_id = fleet.fleet_id AND current.thread_id = leader.thread_id
                        AND t.project_id = fleet.project_id)
          AND json_extract(fleet.payload_json, '$.coordinatorEpoch') = ${expected.coordinatorEpoch}
          AND json_extract(worker_role.value, '$.currentGeneration') = ${expected.generation}
          AND EXISTS (SELECT 1 FROM orchestration_v2_projection_threads t
                      WHERE t.thread_id = worker.thread_id AND t.project_id = fleet.project_id
                        AND t.deleted_at IS NULL AND t.archived_at IS NULL)
        `
        }
      ON CONFLICT (message_id) DO NOTHING
      RETURNING message_id
    `;
    if (expected !== undefined && rows.length === 1) accepted = true;
  }
  return intent === undefined || accepted;
});

export const claimFleetResult = Effect.fn("FleetAssignments.claimResult")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly messageId: MessageId;
    readonly threadId: ThreadId;
    readonly deliveredAt: string;
  },
) {
  const claimed = yield* sql`
    UPDATE fleet_assignments
    SET delivered_at = ${input.deliveredAt}, delivered_to_thread_id = ${input.threadId}
    WHERE message_id = ${input.messageId} AND delivered_at IS NULL
      AND EXISTS (SELECT 1 FROM fleet_current_leaders leader
                  WHERE leader.fleet_id = fleet_assignments.fleet_id AND leader.thread_id = ${input.threadId})
    RETURNING message_id
  `;
  return claimed.length === 1;
});

/** Consume the wake in the transaction that queues the next leader turn. */
export const claimFleetWake = Effect.fn("FleetAssignments.claimWake")(function* (
  sql: SqlClient.SqlClient,
  input: { readonly messageId: MessageId; readonly threadId: ThreadId; readonly at: string },
) {
  const rows = yield* sql`
    UPDATE fleet_assignments
    SET wake_enqueued_at = ${input.at}, delivered_at = COALESCE(delivered_at, ${input.at}),
        delivered_to_thread_id = COALESCE(delivered_to_thread_id, ${input.threadId})
    WHERE message_id = ${input.messageId} AND wake_requested = 1 AND wake_enqueued_at IS NULL
      AND EXISTS (SELECT 1 FROM orchestration_v2_projection_runs run
                  WHERE run.run_id = fleet_assignments.worker_run_id
                    AND run.status IN ('completed', 'failed', 'interrupted', 'cancelled', 'rolled_back'))
      AND EXISTS (SELECT 1 FROM fleet_current_leaders leader
                  WHERE leader.fleet_id = fleet_assignments.fleet_id AND leader.thread_id = ${input.threadId})
    RETURNING message_id
  `;
  return rows.length === 1;
});
