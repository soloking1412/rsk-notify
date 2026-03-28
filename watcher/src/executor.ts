import { ethers } from "ethers";
import { WatcherConfig, SubscriptionConfig, LogResult, PendingSettlement } from "./types";
import { activityStore } from "./event-store";

// Import ABI from compiled artifacts
// eslint-disable-next-line @typescript-eslint/no-var-requires
const RegistryArtifact = require("../../artifacts/contracts/EventSubscriptionRegistry.sol/EventSubscriptionRegistry.json");

export class Executor {
  private wallet: ethers.Wallet;
  private registry: ethers.Contract;
  private config: WatcherConfig;
  private pendingSettlements: Map<number, PendingSettlement>;

  // RSK requires legacy type-0 transactions — no EIP-1559 support
  private static readonly GAS_PRICE = ethers.parseUnits("0.065", "gwei");
  private static readonly GAS_LIMIT_TRIGGER = 200_000n;
  private static readonly GAS_LIMIT_SETTLE = 100_000n;

  constructor(config: WatcherConfig, provider: ethers.JsonRpcProvider) {
    this.config = config;
    this.wallet = new ethers.Wallet(config.executorPrivateKey, provider);
    this.registry = new ethers.Contract(
      config.registryAddress,
      RegistryArtifact.abi,
      this.wallet
    );
    this.pendingSettlements = new Map();
  }

  async trigger(sub: SubscriptionConfig, log: LogResult): Promise<void> {
    if (sub.subscriptionId === undefined) {
      console.warn(
        `[Executor] Subscription "${sub.id}" has no subscriptionId — skipping trigger. ` +
        `Set subscriptionId in subscriptions.yaml after calling createSubscription.`
      );
      return;
    }

    const id = sub.subscriptionId;

    const triggerProof = ethers.AbiCoder.defaultAbiCoder().encode(
      ["bytes32", "uint256"],
      [log.transactionHash, log.blockNumber]
    );

    try {
      console.log(`[Executor] Triggering subscription ${id} (tx ${log.transactionHash})`);

      const tx = await this.registry.triggerSubscription(id, triggerProof, {
        gasPrice: Executor.GAS_PRICE,
        gasLimit: Executor.GAS_LIMIT_TRIGGER,
      });

      console.log(`[Executor] Trigger tx: ${tx.hash}`);
      const receipt = await tx.wait(1);

      if (receipt && receipt.status === 1) {
        console.log(
          `[Executor] Subscription ${id} triggered (block ${receipt.blockNumber})`
        );

        const now = Math.floor(Date.now() / 1000);
        const settleableAt = now + this.config.challengePeriodSeconds;

        this.pendingSettlements.set(id, {
          subscriptionId: id,
          executor: this.wallet.address,
          triggeredAt: now,
          settleableAt,
          txHash: tx.hash as string,
        });

        activityStore.add({
          type: "triggered",
          subscriptionId: id,
          subscriptionLabel: sub.id,
          txHash: tx.hash as string,
          blockNumber: receipt.blockNumber,
          message: `🔔 Subscription <strong>${sub.id}</strong> triggered — challenge period started (${this.config.challengePeriodSeconds}s)`,
        });
      } else {
        console.error(`[Executor] Trigger tx failed: ${tx.hash}`);
        activityStore.add({
          type: "error",
          subscriptionId: id,
          subscriptionLabel: sub.id,
          message: `Trigger tx failed for subscription ${id}`,
        });
      }
    } catch (err) {
      const errMsg = String(err);
      if (errMsg.includes("WrongStatus")) {
        console.log(
          `[Executor] Subscription ${id} is already triggered/settled/cancelled — skipping`
        );
      } else if (errMsg.includes("AlreadyExpired")) {
        console.log(`[Executor] Subscription ${id} has expired — skipping`);
      } else {
        console.error(`[Executor] Error triggering subscription ${id}:`, errMsg);
        activityStore.add({
          type: "error",
          subscriptionId: id,
          subscriptionLabel: sub.id,
          message: `Error triggering subscription ${id}: ${errMsg.slice(0, 80)}`,
        });
      }
    }
  }

  async processPendingSettlements(): Promise<void> {
    const now = Math.floor(Date.now() / 1000);

    for (const [id, pending] of this.pendingSettlements.entries()) {
      if (now < pending.settleableAt) {
        const waitSecs = pending.settleableAt - now;
        console.log(`[Executor] Subscription ${id}: ${waitSecs}s until settleable`);
        continue;
      }

      try {
        console.log(`[Executor] Settling subscription ${id}...`);

        const tx = await this.registry.settleSubscription(id, {
          gasPrice: Executor.GAS_PRICE,
          gasLimit: Executor.GAS_LIMIT_SETTLE,
        });

        console.log(`[Executor] Settle tx: ${tx.hash}`);
        const receipt = await tx.wait(1);

        if (receipt && receipt.status === 1) {
          console.log(`[Executor] Subscription ${id} settled`);
          activityStore.add({
            type: "settled",
            subscriptionId: id,
            txHash: tx.hash as string,
            blockNumber: receipt.blockNumber,
            message: `✅ Subscription <strong>${id}</strong> settled — executor reward paid`,
          });
          this.pendingSettlements.delete(id);
        } else {
          console.error(`[Executor] Settle tx failed: ${tx.hash}`);
        }
      } catch (err) {
        const errMsg = String(err);
        if (errMsg.includes("WrongStatus")) {
          console.log(
            `[Executor] Subscription ${id} is no longer in Triggered state (disputed/cancelled) — removing from pending`
          );
          activityStore.add({
            type: "disputed",
            subscriptionId: id,
            message: `🚨 Subscription ${id} disputed or cancelled — removed from settlement queue`,
          });
          this.pendingSettlements.delete(id);
        } else if (errMsg.includes("ChallengePeriodNotElapsed")) {
          console.log(`[Executor] Subscription ${id}: challenge period not elapsed yet`);
        } else {
          console.error(`[Executor] Error settling subscription ${id}:`, errMsg);
          activityStore.add({
            type: "error",
            subscriptionId: id,
            message: `Error settling subscription ${id}: ${errMsg.slice(0, 80)}`,
          });
        }
      }
    }
  }

  getPendingSettlements(): Map<number, PendingSettlement> {
    return this.pendingSettlements;
  }

  getAddress(): string {
    return this.wallet.address;
  }
}
