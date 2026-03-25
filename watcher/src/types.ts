export interface SubscriptionConfig {
  /** Human-readable label for logging */
  id: string;
  /** Target contract address to monitor */
  targetContract: string;
  /** Event signature string, e.g. "Transfer(address,address,uint256)" */
  eventSignature: string;
  /** keccak256 of eventSignature — computed by config loader */
  eventSignatureHash: string;
  /** On-chain subscription ID (set after createSubscription is called) */
  subscriptionId?: number;
}

export interface WatcherConfig {
  rpcUrl: string;
  chainId: number;
  rpcTimeoutMs: number;
  registryAddress: string;
  executorPrivateKey: string;
  challengePeriodSeconds: number;
  pollingIntervalMs: number;
  fromBlock?: number;
  subscriptions: SubscriptionConfig[];
}

export interface LogResult {
  blockNumber: number;
  transactionHash: string;
  address: string;
  topics: string[];
  data: string;
}

export interface PendingSettlement {
  subscriptionId: number;
  executor: string;
  triggeredAt: number;
  settleableAt: number;
  txHash: string;
}
