import * as dotenv from "dotenv";
import * as fs from "fs";
import * as path from "path";
import * as yaml from "js-yaml";
import { ethers } from "ethers";
import { WatcherConfig, SubscriptionConfig } from "./types";

dotenv.config();

interface RawSubscription {
  id: string;
  targetContract: string;
  eventSignature: string;
  subscriptionId?: number;
}

interface RawConfig {
  subscriptions: RawSubscription[];
}

function requireEnv(name: string): string {
  const val = process.env[name];
  if (!val) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return val;
}

export function loadConfig(): WatcherConfig {
  const rpcUrl = requireEnv("RSK_RPC_URL");
  const registryAddress = requireEnv("REGISTRY_ADDRESS");
  const executorPrivateKey = requireEnv("EXECUTOR_PRIVATE_KEY");

  const challengePeriodSeconds = parseInt(
    process.env.CHALLENGE_PERIOD_SECONDS ?? "3600",
    10
  );
  const pollingIntervalMs = parseInt(
    process.env.POLLING_INTERVAL_MS ?? "15000",
    10
  );
  const fromBlock = process.env.FROM_BLOCK
    ? parseInt(process.env.FROM_BLOCK, 10)
    : undefined;

  // Load subscription definitions from YAML
  const configPath =
    process.env.SUBSCRIPTIONS_CONFIG_PATH ??
    path.join(process.cwd(), "config", "subscriptions.yaml");

  if (!fs.existsSync(configPath)) {
    throw new Error(
      `Subscriptions config not found at: ${configPath}\n` +
      `Copy config/subscriptions.example.yaml to config/subscriptions.yaml and edit it.`
    );
  }

  const raw = yaml.load(fs.readFileSync(configPath, "utf8")) as RawConfig;

  if (!raw?.subscriptions || !Array.isArray(raw.subscriptions)) {
    throw new Error("Invalid subscriptions config: expected a 'subscriptions' array");
  }

  const subscriptions: SubscriptionConfig[] = raw.subscriptions.map((s) => {
    if (!s.id || !s.targetContract || !s.eventSignature) {
      throw new Error(
        `Invalid subscription entry: each must have id, targetContract, and eventSignature`
      );
    }
    return {
      id: s.id,
      targetContract: s.targetContract,
      eventSignature: s.eventSignature,
      eventSignatureHash: ethers.keccak256(ethers.toUtf8Bytes(s.eventSignature)),
      subscriptionId: s.subscriptionId,
    };
  });

  const chainId = parseInt(process.env.CHAIN_ID ?? "31", 10); // 31 = RSK Testnet, 30 = RSK Mainnet
  const rpcTimeoutMs = parseInt(process.env.RPC_TIMEOUT_MS ?? "30000", 10);

  return {
    rpcUrl,
    chainId,
    rpcTimeoutMs,
    registryAddress,
    executorPrivateKey,
    challengePeriodSeconds,
    pollingIntervalMs,
    fromBlock,
    subscriptions,
  };
}
