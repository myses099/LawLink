import { applyDialCompletionTx } from "./attempts";
import type { DialerCommandHooks } from "./commands";

export function createDialerCommandHooks(): DialerCommandHooks {
  return {
    onCompleted: async ({
      tx,
      command,
      completion,
      now,
    }) => {
      await applyDialCompletionTx(tx, {
        commandId: command.id,
        technicalResult: completion.technicalResult,
        startedAt: completion.startedAt,
        endedAt: completion.endedAt,
        durationSeconds: completion.durationSeconds,
        failureCode: completion.failureCode,
        now,
      });
    },
  };
}
