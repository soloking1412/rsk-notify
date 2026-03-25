/**
 * interact.ts — demonstrates the full rsk-notify lifecycle on a local node.
 *
 * Run after deploying:
 *   npx hardhat run scripts/interact.ts --network localhost
 *
 * Lifecycle demonstrated:
 *   1. Create subscription (subscriber locks RBTC)
 *   2. Trigger subscription (executor reports event)
 *   3. Wait for challenge period
 *   4. Settle subscription (executor collects reward)
 */
import { ethers, network } from "hardhat";
import * as fs from "fs";
import * as path from "path";
import { time } from "@nomicfoundation/hardhat-network-helpers";

async function main() {
  const [subscriber, executor] = await ethers.getSigners();

  // Load deployed address from deployments/
  const deploymentPath = path.join(
    __dirname,
    "..",
    "deployments",
    `${network.name}.json`
  );
  if (!fs.existsSync(deploymentPath)) {
    throw new Error(
      `No deployment found for network "${network.name}". Run deploy.ts first.`
    );
  }
  const deployment = JSON.parse(fs.readFileSync(deploymentPath, "utf8"));
  const registryAddress = deployment.address as string;

  const registry = await ethers.getContractAt(
    "EventSubscriptionRegistry",
    registryAddress
  );

  console.log("=== rsk-notify lifecycle demo ===");
  console.log("Registry:", registryAddress);
  console.log("Subscriber:", subscriber.address);
  console.log("Executor:", executor.address);

  // --- Step 1: Create subscription ---
  const targetContract = "0x542FDA317318eBf1d3DEAf76E0B632741A7e677d"; // WRBTC placeholder
  const eventSigHash = ethers.keccak256(
    ethers.toUtf8Bytes("Transfer(address,address,uint256)")
  );
  const conditionHash = ethers.keccak256(ethers.toUtf8Bytes("amount>1000"));
  const expiry = Math.floor(Date.now() / 1000) + 86400; // 24 hours from now
  const reward = ethers.parseEther("0.01");

  console.log("\n[1] Creating subscription...");
  const createTx = await registry
    .connect(subscriber)
    .createSubscription(targetContract, eventSigHash, conditionHash, expiry, {
      value: reward,
    });
  const createReceipt = await createTx.wait();
  const createEvent = createReceipt?.logs
    .map((log) => {
      try {
        return registry.interface.parseLog(log);
      } catch {
        return null;
      }
    })
    .find((e) => e?.name === "SubscriptionCreated");

  const subId = createEvent?.args.id as bigint;
  console.log("  Subscription ID:", subId.toString());
  console.log("  Net reward:", ethers.formatEther(createEvent?.args.reward), "RBTC");

  // --- Step 2: Trigger subscription ---
  console.log("\n[2] Triggering subscription...");
  const triggerProof = ethers.AbiCoder.defaultAbiCoder().encode(
    ["bytes32", "uint256"],
    [ethers.ZeroHash, 12345n]
  );
  const triggerTx = await registry
    .connect(executor)
    .triggerSubscription(subId, triggerProof);
  await triggerTx.wait();
  console.log("  Triggered by executor:", executor.address);

  let sub = await registry.getSubscription(subId);
  console.log("  Status:", sub.status, "(1 = Triggered)");

  // --- Step 3: Wait for challenge period ---
  console.log("\n[3] Advancing time past challenge period (local network only)...");
  if (network.name === "localhost" || network.name === "hardhat") {
    await time.increase(deployment.constructorArgs.challengePeriod + 1);
    console.log("  Time advanced.");
  } else {
    console.log("  On live network — wait", deployment.constructorArgs.challengePeriod, "seconds.");
  }

  // --- Step 4: Settle ---
  console.log("\n[4] Settling subscription...");
  const executorBalanceBefore = await ethers.provider.getBalance(executor.address);
  const settleTx = await registry.connect(executor).settleSubscription(subId);
  await settleTx.wait();
  const executorBalanceAfter = await ethers.provider.getBalance(executor.address);

  sub = await registry.getSubscription(subId);
  console.log("  Status:", sub.status, "(2 = Settled)");
  console.log(
    "  Executor balance delta:",
    ethers.formatEther(executorBalanceAfter - executorBalanceBefore),
    "RBTC (approximate, after gas)"
  );

  console.log("\n=== Demo complete ===");
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
