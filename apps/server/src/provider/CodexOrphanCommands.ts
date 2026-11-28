import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type * as ProcessRunner from "../processRunner.ts";
import type * as ResourceMonitorBinary from "../resourceTelemetry/ResourceMonitorBinary.ts";

export const CODEX_APP_SERVER_OWNER_ENV = "T3CODE_CODEX_APP_SERVER_ID";

/** Codex sets this on commands to their item ID. */
export const CODEX_COMMAND_ITEM_ENV = "CODEX_TOOL_CALL_ID";

const encodeRequest = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      owner: Schema.String,
      startedAtMs: Schema.Int,
      itemIds: Schema.Array(Schema.String),
    }),
  ),
);

export const reap = Effect.fn("CodexOrphanCommands.reap")(
  function* (
    runner: ProcessRunner.ProcessRunner["Service"],
    binary: ResourceMonitorBinary.ResourceMonitorBinary["Service"],
    input: {
      readonly owner: string;
      readonly startedAtMs: number;
      readonly itemIds: ReadonlySet<string>;
    },
  ) {
    if (input.itemIds.size === 0) return;

    const command = yield* binary.resolve;
    const result = yield* runner.run({
      command,
      args: ["--reap-codex-commands"],
      stdin: yield* encodeRequest({ ...input, itemIds: [...input.itemIds] }),
      timeout: "2 seconds",
      maxOutputBytes: 4096,
    });
    if (result.code !== 0 || result.stdout.trim() !== "ok") {
      yield* Effect.logWarning("The native helper could not safely stop orphaned Codex commands");
    }
  },
  Effect.catch(() =>
    Effect.logWarning("The native helper could not safely stop orphaned Codex commands"),
  ),
);
