import * as http from "http";
import * as fs from "fs";
import * as path from "path";
import { ethers } from "ethers";
import { WatcherConfig, PendingSettlement } from "./types";
import { activityStore } from "./event-store";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const RegistryArtifact = require("../../artifacts/contracts/EventSubscriptionRegistry.sol/EventSubscriptionRegistry.json");

export class Dashboard {
  private server: http.Server;
  private config: WatcherConfig;
  private provider: ethers.JsonRpcProvider;
  private registry: ethers.Contract;
  private getPendingSettlements: () => Map<number, PendingSettlement>;

  constructor(
    config: WatcherConfig,
    provider: ethers.JsonRpcProvider,
    getPendingSettlements: () => Map<number, PendingSettlement>
  ) {
    this.config = config;
    this.provider = provider;
    this.registry = new ethers.Contract(
      config.registryAddress,
      RegistryArtifact.abi,
      provider
    );
    this.getPendingSettlements = getPendingSettlements;
    this.server = this.createServer();
  }

  private json(res: http.ServerResponse, data: unknown, status = 200): void {
    res.writeHead(status, {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*",
    });
    res.end(JSON.stringify(data));
  }

  private createServer(): http.Server {
    return http.createServer(async (req, res) => {
      const url = (req.url ?? "/").split("?")[0];

      try {
        if (url === "/api/status") {
          await this.handleStatus(res);
        } else if (url === "/api/subscriptions") {
          await this.handleSubscriptions(res);
        } else if (url === "/api/activity") {
          this.handleActivity(res);
        } else {
          // Serve the dashboard HTML
          const htmlPath = path.join(__dirname, "..", "public", "index.html");
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end(fs.readFileSync(htmlPath, "utf8"));
        }
      } catch (err) {
        console.error("[Dashboard] Request error:", err);
        this.json(res, { error: String(err) }, 500);
      }
    });
  }

  private async handleStatus(res: http.ServerResponse): Promise<void> {
    const [currentBlock, challengePeriod, accumulatedFees] = await Promise.all([
      this.provider.getBlockNumber(),
      this.registry.challengePeriod(),
      this.registry.accumulatedFees(),
    ]);

    this.json(res, {
      currentBlock,
      registryAddress: this.config.registryAddress,
      chainId: this.config.chainId,
      challengePeriod: Number(challengePeriod),
      accumulatedFeesWei: accumulatedFees.toString(),
      pendingSettlements: this.getPendingSettlements().size,
      pollingIntervalMs: this.config.pollingIntervalMs,
    });
  }

  private async handleSubscriptions(res: http.ServerResponse): Promise<void> {
    const pending = this.getPendingSettlements();

    const results = await Promise.all(
      this.config.subscriptions.map(async (sub) => {
        let onChainStatus: number | null = null;
        let reward: string | null = null;
        let expiry: number | null = null;
        let executor: string | null = null;
        let triggeredAt: number | null = null;

        if (sub.subscriptionId != null) {
          try {
            const data = await this.registry.getSubscription(sub.subscriptionId);
            onChainStatus = Number(data.status);
            reward = data.reward.toString();
            expiry = Number(data.expiry);
            executor = data.executor;
            triggeredAt = Number(data.triggeredAt);
          } catch {
            // RPC error — surface null values, UI handles gracefully
          }
        }

        const pendingEntry = sub.subscriptionId != null
          ? pending.get(sub.subscriptionId)
          : undefined;

        return {
          id: sub.id,
          subscriptionId: sub.subscriptionId ?? null,
          targetContract: sub.targetContract,
          eventSignature: sub.eventSignature,
          onChainStatus,
          reward,
          expiry,
          executor,
          triggeredAt,
          settleableAt: pendingEntry?.settleableAt ?? null,
        };
      })
    );

    this.json(res, results);
  }

  private handleActivity(res: http.ServerResponse): void {
    this.json(res, activityStore.getAll());
  }

  start(port: number): void {
    this.server.listen(port, "0.0.0.0", () => {
      console.log(`[Dashboard] http://localhost:${port}`);
    });
  }

  stop(): void {
    this.server.close();
  }
}
