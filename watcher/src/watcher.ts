import { ethers } from "ethers";
import { WatcherConfig, SubscriptionConfig, LogResult } from "./types";
import { activityStore } from "./event-store";

export class EventWatcher {
  private config: WatcherConfig;
  private provider: ethers.JsonRpcProvider;
  private lastProcessedBlock: number;
  private onEventFound: (sub: SubscriptionConfig, log: LogResult) => Promise<void>;

  // RSK public nodes may limit eth_getLogs block ranges — stay conservative
  private static readonly MAX_BLOCK_RANGE = 100;

  constructor(
    config: WatcherConfig,
    onEventFound: (sub: SubscriptionConfig, log: LogResult) => Promise<void>
  ) {
    this.config = config;
    this.provider = EventWatcher.buildProvider(config.rpcUrl, config.chainId, config.rpcTimeoutMs);
    this.lastProcessedBlock = config.fromBlock ?? 0;
    this.onEventFound = onEventFound;
  }

  // staticNetwork skips eth_chainId auto-detection; FetchRequest sets the timeout.
  private static buildProvider(
    rpcUrl: string,
    chainId: number,
    timeoutMs: number
  ): ethers.JsonRpcProvider {
    const fetchReq = new ethers.FetchRequest(rpcUrl);
    fetchReq.timeout = timeoutMs;
    const network = new ethers.Network("rsk", chainId);
    return new ethers.JsonRpcProvider(fetchReq, network, { staticNetwork: true });
  }

  async initialize(): Promise<void> {
    if (this.lastProcessedBlock === 0) {
      const currentBlock = await this.provider.getBlockNumber();
      this.lastProcessedBlock = currentBlock - 1;
      console.log(`[Watcher] Starting from block ${this.lastProcessedBlock}`);
    } else {
      console.log(`[Watcher] Resuming from block ${this.lastProcessedBlock}`);
    }
  }

  async poll(): Promise<void> {
    const currentBlock = await this.provider.getBlockNumber();

    if (currentBlock <= this.lastProcessedBlock) return;

    for (const sub of this.config.subscriptions) {
      await this.processSubscription(sub, this.lastProcessedBlock + 1, currentBlock);
    }

    this.lastProcessedBlock = currentBlock;
  }

  private async processSubscription(
    sub: SubscriptionConfig,
    fromBlock: number,
    toBlock: number
  ): Promise<void> {
    // Paginate requests to stay within RSK RPC block range limits
    let start = fromBlock;
    while (start <= toBlock) {
      const end = Math.min(start + EventWatcher.MAX_BLOCK_RANGE - 1, toBlock);

      try {
        const logs = await this.provider.getLogs({
          address: sub.targetContract,
          topics: [sub.eventSignatureHash],
          fromBlock: start,
          toBlock: end,
        });

        for (const log of logs) {
          console.log(
            `[Watcher] Event match for "${sub.id}" — ` +
            `tx ${log.transactionHash} (block ${log.blockNumber})`
          );
          activityStore.add({
            type: "detected",
            subscriptionId: sub.subscriptionId,
            subscriptionLabel: sub.id,
            txHash: log.transactionHash,
            blockNumber: log.blockNumber,
            message: `⚡ Event detected for <strong>${sub.id}</strong> — ${sub.eventSignature.split("(")[0]}(…)`,
          });
          const logResult: LogResult = {
            blockNumber: log.blockNumber,
            transactionHash: log.transactionHash,
            address: log.address,
            topics: [...log.topics],
            data: log.data,
          };
          await this.onEventFound(sub, logResult);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`[Watcher] getLogs error for "${sub.id}" blocks ${start}-${end}: ${msg}`);
        activityStore.add({
          type: "error",
          subscriptionLabel: sub.id,
          message: `RPC error polling "${sub.id}": ${msg.slice(0, 80)}`,
        });
      }

      start = end + 1;
    }
  }

  getProvider(): ethers.JsonRpcProvider {
    return this.provider;
  }

  getLastProcessedBlock(): number {
    return this.lastProcessedBlock;
  }
}
