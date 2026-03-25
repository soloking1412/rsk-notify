import { loadConfig } from "./config";
import { EventWatcher } from "./watcher";
import { Executor } from "./executor";
import { SubscriptionConfig, LogResult } from "./types";

async function main(): Promise<void> {
  console.log("=== rsk-notify watcher daemon ===");

  const config = loadConfig();
  console.log(`Registry:          ${config.registryAddress}`);
  console.log(`RPC:               ${config.rpcUrl}`);
  console.log(`Subscriptions:     ${config.subscriptions.length}`);
  console.log(`Challenge period:  ${config.challengePeriodSeconds}s`);
  console.log(`Polling interval:  ${config.pollingIntervalMs}ms`);

  // Forward-declare executor so the watcher callback can reference it
  let executor: Executor;

  const watcher = new EventWatcher(
    config,
    async (sub: SubscriptionConfig, log: LogResult) => {
      await executor.trigger(sub, log);
    }
  );

  executor = new Executor(config, watcher.getProvider());
  console.log(`Executor address:  ${executor.getAddress()}`);

  await watcher.initialize();

  let running = true;
  let pollCount = 0;

  const shutdown = (): void => {
    console.log("\n[rsk-notify] Shutdown signal received. Stopping...");
    running = false;
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  console.log("\n[rsk-notify] Polling for on-chain events...\n");

  while (running) {
    try {
      await watcher.poll();
      await executor.processPendingSettlements();

      pollCount++;
      if (pollCount % 10 === 0) {
        const pending = executor.getPendingSettlements().size;
        const lastBlock = watcher.getLastProcessedBlock();
        console.log(
          `[rsk-notify] Poll #${pollCount} — last block: ${lastBlock}, pending settlements: ${pending}`
        );
      }
    } catch (err) {
      console.error("[rsk-notify] Poll error:", err instanceof Error ? err.message : err);
      // Log and continue — a single RPC failure should not crash the daemon
    }

    await sleep(config.pollingIntervalMs);
  }

  console.log("[rsk-notify] Daemon stopped cleanly.");
  process.exit(0);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

main().catch((err) => {
  console.error("[rsk-notify] Fatal startup error:", err);
  process.exit(1);
});
