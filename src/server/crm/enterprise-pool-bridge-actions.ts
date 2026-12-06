"use server";

import {
  bridgeEnterprisePoolBatch,
  previewEnterprisePoolBridge,
  type EnterprisePoolBridgeBatchInput,
  type EnterprisePoolBridgePreviewInput,
} from "./enterprise-pool-bridge";

export async function previewEnterprisePoolBridgeAction(
  input: EnterprisePoolBridgePreviewInput,
) {
  return previewEnterprisePoolBridge(input);
}

export async function bridgeEnterprisePoolBatchAction(
  input: EnterprisePoolBridgeBatchInput,
) {
  return bridgeEnterprisePoolBatch(input);
}
