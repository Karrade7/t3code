import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  FleetId,
  FleetRoleId,
  MessageId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type FleetSnapshot,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as OrchestratorMcpService from "../mcp/OrchestratorMcpService.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { DispatchModeLimit } from "../orchestration-v2/DispatchModeLimit.ts";
import { assignmentTaskHash } from "./assignmentTaskHash.ts";
import { CurrentFleetDispatch } from "./FleetAssignmentStore.ts";
import { assignFleetWork } from "./FleetDispatch.ts";
import * as FleetService from "./FleetService.ts";

const environmentId = EnvironmentId.make("local");
const leader = ThreadId.make("leader");
const worker = ThreadId.make("author");
const coordinatorRoleId = FleetRoleId.make("leader-role");
const assignedAt = "2026-01-01T00:00:00.000Z";
const scope = {
  environmentId,
  issuedAt: 0,
  requestNamespace: "test-leader",
  capabilities: new Set(["orchestration"] as const),
  thread: {
    threadId: leader,
    providerSessionId: "session",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
} satisfies McpInvocationContext.McpInvocationScope;
const snapshot: FleetSnapshot = {
  callerRoleId: coordinatorRoleId,
  isCurrentAttachment: true,
  sessions: [],
  fleet: {
    id: FleetId.make("fleet"),
    name: "Local fleet",
    projectId: liveThreadShell(leader).projectId,
    environmentId,
    lifecycle: "active",
    revision: 2,
    coordinatorEpoch: 1,
    createdAt: assignedAt,
    updatedAt: assignedAt,
    roles: [
      {
        id: coordinatorRoleId,
        name: "Leader",
        kind: "coordinator",
        lifecycle: "active",
        remit: "",
        currentGeneration: 1,
        incarnations: [],
      },
      {
        id: FleetRoleId.make("author-role"),
        name: "Build author",
        kind: "worker",
        lifecycle: "active",
        remit: "",
        currentGeneration: 1,
        incarnations: [
          {
            threadId: worker,
            environmentId,
            generation: 1,
            attachedAt: assignedAt,
            releasedAt: null,
          },
        ],
      },
      {
        id: FleetRoleId.make("old-role"),
        name: "Old author",
        kind: "worker",
        lifecycle: "retired",
        remit: "",
        currentGeneration: null,
        incarnations: [],
      },
    ],
  },
};

const fixture = (
  binding: FleetSnapshot,
  findAssignment: FleetService.FleetService["Service"]["findAssignment"] = () => Effect.undefined,
) => {
  const sends: Parameters<
    OrchestratorMcpService.OrchestratorMcpService["Service"]["sendToThread"]
  >[1][] = [];
  const ids: string[] = [];
  const layer = Layer.mergeAll(
    Layer.succeed(McpInvocationContext.McpInvocationContext, scope),
    Layer.mock(FleetService.FleetService)({ read: () => Effect.succeed(binding), findAssignment }),
    Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
    Layer.mock(ThreadManagementService.ThreadManagementService)({
      getThreadShell: () => Effect.succeed(liveThreadShell(leader)),
    }),
    Layer.mock(OrchestratorMcpService.OrchestratorMcpService)({
      sendToThread: (_scope, input, assignedIds) =>
        Effect.gen(function* () {
          const limit = yield* DispatchModeLimit;
          const intent = yield* CurrentFleetDispatch;
          assert.equal(limit?.runtimeMode, liveThreadShell(leader).runtimeMode);
          assert.equal(limit?.interactionMode, liveThreadShell(leader).interactionMode);
          assert.equal(assignedIds?.commandId, intent?.commandId);
          assert.equal(assignedIds?.messageId, intent?.messageId);
          assert.isDefined(assignedIds);
          ids.push(assignedIds!.commandId);
          sends.push(input);
          return {
            threadId: input.threadId,
            messageId: MessageId.make("message"),
            runId: RunId.make("run"),
            status: "queued" as const,
            delivery: "queued" as const,
          };
        }),
    }),
  );
  return { layer, sends, ids };
};

it.effect("queues successive assignments in the same named worker chat", () => {
  const { layer, sends } = fixture(snapshot);
  return Effect.gen(function* () {
    yield* assignFleetWork({
      worker: "Build Author",
      task: "Write a failing test",
      clientRequestId: "red",
    });
    yield* assignFleetWork({
      worker: "author-role",
      task: "Fix the test",
      clientRequestId: "green",
    });
    assert.deepEqual(
      sends.map(({ threadId, mode }) => [threadId, mode]),
      [
        [worker, "queue"],
        [worker, "queue"],
      ],
    );
    assert.notEqual(sends[0]?.clientRequestId, sends[1]?.clientRequestId);
  }).pipe(Effect.provide(layer));
});

it.effect("reuses the assignment receipt across leader provider sessions", () => {
  const { layer, ids } = fixture(snapshot);
  return Effect.gen(function* () {
    const send = assignFleetWork({
      worker: "author-role",
      task: "Continue",
      clientRequestId: "retry",
    });
    yield* send;
    yield* send.pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, {
        ...scope,
        requestNamespace: "reconnected",
        thread: { ...scope.thread, providerSessionId: "next-session" },
      }),
    );
    assert.equal(ids.length, 2);
    assert.equal(ids[0], ids[1]);
  }).pipe(Effect.provide(layer));
});

it.effect("returns both original assignments after the worker releases its chat", () =>
  Effect.gen(function* () {
    const released: FleetSnapshot = {
      ...snapshot,
      fleet: {
        ...snapshot.fleet,
        roles: snapshot.fleet.roles.map((role) =>
          role.name !== "Build author"
            ? role
            : {
                ...role,
                currentGeneration: null,
                incarnations: role.incarnations.map((entry) => ({
                  ...entry,
                  releasedAt: assignedAt,
                })),
              },
        ),
      },
    };
    for (const worktreeBase of [undefined, "main"]) {
      const runId = RunId.make("accepted-run");
      const { layer, sends } = fixture(released, (input) =>
        Effect.sync(() => {
          assert.deepEqual(input.previousWorkerThreads, [worker]);
          return {
            messageId: input.messageIds[0]!,
            threadId: worker,
            runId,
            status: "completed" as const,
            originalTaskHash: assignmentTaskHash("Continue"),
            worktreeBase: worktreeBase ?? null,
            wakeRequested: 0,
            delivery: "queued" as const,
          };
        }),
      );
      const result = yield* assignFleetWork({
        worker: "author-role",
        task: "Continue",
        clientRequestId: "retry",
        worktreeBase,
      }).pipe(Effect.provide(layer));
      assert.equal(result.runId, runId);
      assert.deepEqual(sends, []);
    }
  }),
);

it.effect("gives a replacement chat its own worktree claim after an unfinished launch", () =>
  Effect.gen(function* () {
    const claims = new Map<CommandId, ThreadId>();
    const messages: Array<MessageId | undefined> = [];
    const launch = Layer.mock(ThreadLaunchService.ThreadLaunchService)({
      checkWorktreeBase: () => Effect.void,
      launch: (input) =>
        Effect.gen(function* () {
          assert.isFalse(
            claims.has(input.commandId),
            "preparation claim belongs to the released chat",
          );
          claims.set(input.commandId, input.threadId!);
          messages.push(input.initialMessage?.messageId);
          return yield* new ThreadLaunchService.ThreadLaunchError({
            commandId: input.commandId,
            projectId: input.projectId,
            operation: "dispatch-message",
            cause: "worker released after thread metadata committed",
          });
        }),
    });
    for (const generation of [1, 2]) {
      const binding = {
        ...snapshot,
        fleet: {
          ...snapshot.fleet,
          roles: snapshot.fleet.roles.map((role) =>
            role.name !== "Build author"
              ? role
              : {
                  ...role,
                  currentGeneration: generation,
                  incarnations: [
                    {
                      ...role.incarnations[0]!,
                      generation,
                      threadId: ThreadId.make(`fleet:fleet:author-role:${generation}`),
                    },
                  ],
                },
          ),
        },
      };
      const call = assignFleetWork({
        worker: "author-role",
        task: "Continue",
        clientRequestId: "retry",
        worktreeBase: "main",
      });
      yield* Effect.result(call.pipe(Effect.provide(Layer.merge(fixture(binding).layer, launch))));
    }
    assert.equal(claims.size, 2);
    assert.isDefined(messages[0]);
    assert.equal(messages[0], messages[1]);
  }),
);

it.effect("refuses retired workers and requests from a former leader", () => {
  const current = fixture(snapshot);
  const former = fixture({ ...snapshot, isCurrentAttachment: false });
  return Effect.gen(function* () {
    const retired = yield* Effect.result(
      assignFleetWork({ worker: "Old author", task: "Continue work", clientRequestId: "old" }).pipe(
        Effect.provide(current.layer),
      ),
    );
    const noLongerLeader = yield* Effect.result(
      assignFleetWork({
        worker: "Build author",
        task: "Continue work",
        clientRequestId: "old",
      }).pipe(Effect.provide(former.layer)),
    );
    assert.isTrue(Result.isFailure(retired));
    assert.isTrue(Result.isFailure(noLongerLeader));
    assert.deepEqual([...current.sends, ...former.sends], []);
  });
});
