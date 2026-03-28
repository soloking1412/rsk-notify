import { loadConfig } from "./config";
import { EventWatcher } from "./watcher";
import { Executor } from "./executor";
import { Dashboard } from "./dashboard";
import { activityStore } from "./event-store";
import { SubscriptionConfig, LogResult } from "./types";

const DASHBOARD_PORT = parseInt(process.env.DASHBOARD_PORT ?? "3000", 10);

async function main(): Promise<void> {
  console.log("=== rsk-notify watcher daemon ===");

  const config = loadConfig();
  console.log(`Registry:          ${config.registryAddress}`);
  console.log(`RPC:               ${config.rpcUrl}`);
  console.log(`Subscriptions:     ${config.subscriptions.length}`);
  console.log(`Challenge period:  ${config.challengePeriodSeconds}s`);
  console.log(`Polling interval:  ${config.pollingIntervalMs}ms`);

  let executor: Executor;

  const watcher = new EventWatcher(
    config,
    async (sub: SubscriptionConfig, log: LogResult) => {
      await executor.trigger(sub, log);
    }
  );

  executor = new Executor(config, watcher.getProvider());
  console.log(`Executor address:  ${executor.getAddress()}`);

  const dashboard = new Dashboard(
    config,
    watcher.getProvider(),
    () => executor.getPendingSettlements()
  );
  dashboard.start(DASHBOARD_PORT);

  await watcher.initialize();

  activityStore.add({
    type: "info",
    message: `Daemon started — watching ${config.subscriptions.length} subscription(s) on chain ${config.chainId}`,
  });

  let running = true;
  let pollCount = 0;

  const shutdown = (): void => {
    console.log("\n[rsk-notify] Shutdown signal received. Stopping...");
    running = false;
    dashboard.stop();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  console.log(`\n[rsk-notify] Dashboard → http://localhost:${DASHBOARD_PORT}`);
  console.log("[rsk-notify] Polling for on-chain events...\n");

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
