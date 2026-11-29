import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { assignmentTaskHash } from "../../fleet/assignmentTaskHash.ts";

const decodeMessage = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ text: Schema.String })),
);

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE fleet_assignments ADD COLUMN original_task_hash TEXT`;
  let after = "";
  while (true) {
    const rows = yield* sql<{ readonly message_id: string; readonly original_json: string | null }>`
      SELECT a.message_id, (
        SELECT e.payload_json
        FROM orchestration_events e
        JOIN orchestration_command_receipts c ON c.command_id = e.command_id
        WHERE e.application_event_version = 2 AND e.aggregate_kind = 'thread'
          AND e.stream_id = a.worker_thread_id AND e.event_type = 'message.updated'
          AND json_extract(e.payload_json, '$.id') = a.message_id
          AND json_type(e.payload_json, '$.text') = 'text'
          AND c.command_type IN ('message.dispatch', 'thread.create') AND c.status = 'accepted'
          AND EXISTS (SELECT 1 FROM orchestration_events first_run
                      WHERE first_run.command_id = e.command_id AND first_run.event_type = 'run.created'
                        AND json_extract(first_run.payload_json, '$.id') = a.worker_run_id)
        ORDER BY e.sequence LIMIT 1
      ) AS original_json
      FROM fleet_assignments a WHERE a.message_id > ${after} ORDER BY a.message_id LIMIT 64
    `;
    for (const row of rows) {
      // A compacted original cannot be reconstructed from an editable message projection.
      if (row.original_json !== null) {
        // SQLite text extraction can replace unpaired surrogates. Decode the stored JSON in JS to preserve UTF-16 code units.
        const { text } = yield* decodeMessage(row.original_json);
        yield* sql`UPDATE fleet_assignments SET original_task_hash = ${assignmentTaskHash(text)}
          WHERE message_id = ${row.message_id}`;
      }
      after = row.message_id;
    }
    if (rows.length < 64) break;
  }
});
