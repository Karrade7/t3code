// @effect-diagnostics-next-line nodeBuiltinImport:off -- Migration and assignment writes use the same synchronous digest inside SQLite transactions.
import * as NodeCrypto from "node:crypto";

/** Persisted by migration 124 and compared when a fleet request is replayed. */
export const assignmentTaskHash = (text: string) =>
  NodeCrypto.createHash("sha256").update(text, "utf16le").digest("hex");
