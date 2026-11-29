import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { assignmentTaskHash } from "../../fleet/assignmentTaskHash.ts";
import { runMigrations } from "../Migrations.ts";

it.effect("backfills the original UTF-16 task fingerprint on upgrade from migration 123", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: 123 });
    const original = "high \ud800, low \udc00, pair \ud83d\ude80, replacement \ufffd";
    const payload = String.raw`{"id":"message","text":"high \ud800, low \udc00, pair \ud83d\ude80, replacement \ufffd"}`;
    yield* sql`INSERT INTO fleet_registry (fleet_id, project_id, revision, payload_json)
      VALUES ('fleet', 'project', 1, '{}')`;
    yield* sql`INSERT INTO fleet_assignments
      (message_id, fleet_id, leader_thread_id, worker_thread_id, worker_run_id, worker_name)
      VALUES ('message', 'fleet', 'leader', 'worker', 'run', 'Author')`;
    yield* sql`INSERT INTO orchestration_events
      (event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at, command_id,
       actor_kind, payload_json, metadata_json, application_event_version)
      VALUES ('input', 'thread', 'worker', 1, 'message.updated', '2026-01-01', 'send',
              'client', ${payload}, '{}', 2),
             ('start', 'thread', 'worker', 2, 'run.created', '2026-01-01', 'send',
              'client', '{"id":"run"}', '{}', 2)`;
    yield* sql`INSERT INTO orchestration_command_receipts
      (command_id, command_type, aggregate_kind, aggregate_id, accepted_at, result_sequence, status)
      VALUES ('send', 'message.dispatch', 'thread', 'worker', '2026-01-01', 2, 'accepted')`;

    yield* runMigrations({ toMigrationInclusive: 124 });
    assert.deepEqual(yield* sql`SELECT original_task_hash FROM fleet_assignments`, [
      { original_task_hash: assignmentTaskHash(original) },
    ]);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
