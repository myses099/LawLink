export async function runCrmDialBackfillOrdered<
  BlockResult,
  InventoryResult,
>(steps: {
  backfillPermanentBlocks: () => Promise<BlockResult>;
  backfillInventory: () => Promise<InventoryResult>;
}) {
  // Fail closed: any newly created inventory must never become dialable
  // before the corresponding permanent blocks have committed.
  const blocks = await steps.backfillPermanentBlocks();
  const inventory = await steps.backfillInventory();
  return { blocks, inventory };
}
