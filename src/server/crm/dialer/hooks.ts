import { applyDialCompletionTx } from "./attempts";
import type { DialerCommandHooks } from "./commands";
import { markDialSessionWechatPausedTx } from "./outcomes";

export function createDialerCommandHooks(): DialerCommandHooks {
  return {
    onProgress: async ({ tx, command, now }) => {
      await markDialSessionWechatPausedTx(tx, {
        commandId: command.id,
        now,
      });
    },
    onCompleted: async ({
      tx,
      command,
      completion,
      now,
    }) => {
      await applyDialCompletionTx(tx, {
        commandId: command.id,
        technicalResult: completion.technicalResult,
        failureCode: completion.failureCode,
        now,
      });
    },
  };
}
