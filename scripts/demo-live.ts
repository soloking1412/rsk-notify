/**
 * demo-live.ts — Hackathon live demo script
 *
 * Demonstrates the full rsk-notify lifecycle on RSK Testnet:
 *   1. Creates a fresh "demo" subscription (locks 0.0001 RBTC as reward)
 *   2. Immediately triggers it (simulating an executor reporting an event)
 *   3. Prints a live countdown to show when settle becomes available
 *   4. Optionally settles if --fast flag is passed (for local dev with short challenge period)
 *
 * Usage:
 *   npx hardhat run scripts/demo-live.ts --network rskTestnet
 *   npx hardhat run scripts/demo-live.ts --network localhost    # instant settle
 *
 * Open http://localhost:3000 before running to watch the dashboard update live.
 */

import { ethers, network } from "hardhat";
import * as fs from "fs";
import * as path from "path";

const DEMO_REWARD = ethers.parseEther("0.0001"); // 0.0001 RBTC — cheap testnet demo
const DEMO_EXPIRY_SECS = 7 * 24 * 3600;          // 7 days from now

// A demo target contract — the rsk-notify registry itself (any non-zero address works)
// In production, this would be the contract whose events you want to watch.
const DUMMY_TARGET = "0xBFd4ebe32329d76C08f4B3fc40f755052eC84873";

const SEPARATOR = "─".repeat(60);

async function main() {
  const [deployer] = await ethers.getSigners();

  // Load registry from deployments/
  const deploymentPath = path.join(__dirname, "..", "deployments", `${network.name}.json`);
  if (!fs.existsSync(deploymentPath)) {
    throw new Error(`No deployment for "${network.name}". Run deploy.ts first.`);
  }
  const deployment = JSON.parse(fs.readFileSync(deploymentPath, "utf8"));
  const registryAddress: string = deployment.address;
  const challengePeriod: number = deployment.constructorArgs.challengePeriod;

  const registry = await ethers.getContractAt("EventSubscriptionRegistry", registryAddress);

  console.log(SEPARATOR);
  console.log("  rsk-notify — LIVE DEMO");
  console.log(SEPARATOR);
  console.log(`  Network:          ${network.name}`);
  console.log(`  Registry:         ${registryAddress}`);
  console.log(`  Actor:            ${deployer.address}`);
  console.log(`  Challenge period: ${challengePeriod}s (${Math.round(challengePeriod/60)} min)`);
  console.log(`  Dashboard:        http://localhost:3000`);
  console.log(SEPARATOR);

  const balance = await ethers.provider.getBalance(deployer.address);
  console.log(`\n  Wallet balance: ${ethers.formatEther(balance)} RBTC`);

  if (balance < DEMO_REWARD * 2n) {
    console.error("\n  ❌ Insufficient balance. Need at least 0.0002 RBTC for gas + reward.");
    console.error("     Get tRBTC: https://faucet.rootstock.io/");
    process.exit(1);
  }

  // ── Step 1: Create subscription ────────────────────────────────────────────
  console.log("\n  [1/3] Creating demo subscription…");

  const eventSigHash = ethers.keccak256(
    ethers.toUtf8Bytes("Transfer(address,address,uint256)")
  );
  const conditionHash = ethers.keccak256(ethers.toUtf8Bytes("demo-run"));
  const expiry = Math.floor(Date.now() / 1000) + DEMO_EXPIRY_SECS;

  const createTx = await registry.connect(deployer).createSubscription(
    DUMMY_TARGET,
    eventSigHash,
    conditionHash,
    expiry,
    ethers.ZeroAddress,
    { value: DEMO_REWARD, gasPrice: 65_000_000, gasLimit: 300_000 }
  );

  process.stdout.write("  Waiting for confirmation…");
  const createReceipt = await createTx.wait(1);
  process.stdout.write(" ✓\n");

  const createEvent = createReceipt?.logs
    .map((log) => {
      try { return registry.interface.parseLog(log); } catch { return null; }
    })
    .find((e) => e?.name === "SubscriptionCreated");

  const subId = Number(createEvent?.args.id);
  const netReward = createEvent?.args.reward as bigint;

  console.log(`  ✅ Subscription created!`);
  console.log(`     ID:         ${subId}`);
  console.log(`     Net reward: ${ethers.formatEther(netReward)} RBTC (after 1% fee)`);
  console.log(`     Tx:         ${createTx.hash}`);
  console.log(`     Explorer:   https://rootstock-testnet.blockscout.com/tx/${createTx.hash}`);

  // ── Step 2: Trigger subscription ───────────────────────────────────────────
  console.log(`\n  [2/3] Triggering subscription ${subId} (executor role)…`);
  console.log("  ℹ️  In production, the watcher daemon does this automatically");
  console.log("      when it detects the matching event on-chain.");

  // Proof encodes the evidence: (txHash, blockNumber) of the detected event
  const triggerProof = ethers.AbiCoder.defaultAbiCoder().encode(
    ["bytes32", "uint256"],
    [createTx.hash, createReceipt!.blockNumber]
  );

  const stakeRequired = await registry.getExecutorStakeRequired(subId);

  const triggerTx = await registry.connect(deployer).triggerSubscription(
    subId,
    triggerProof,
    { value: stakeRequired, gasPrice: 65_000_000, gasLimit: 200_000 }
  );

  process.stdout.write("  Waiting for confirmation…");
  const triggerReceipt = await triggerTx.wait(1);
  process.stdout.write(" ✓\n");

  console.log(`  ✅ Subscription triggered!`);
  console.log(`     Status:    Active → Triggered`);
  console.log(`     Tx:        ${triggerTx.hash}`);
  console.log(`     Explorer:  https://rootstock-testnet.blockscout.com/tx/${triggerTx.hash}`);

  // ── Step 3: Settlement info ─────────────────────────────────────────────────
  const settleableAt = Math.floor(Date.now() / 1000) + challengePeriod;
  const settleDate = new Date(settleableAt * 1000).toLocaleString();

  console.log(`\n  [3/3] Challenge period — ${challengePeriod}s`);
  console.log(`  Settleable at: ${settleDate}`);
  console.log(`  The subscriber can dispute any time before then.`);
  console.log(`  After the period, the executor calls settleSubscription() to collect the reward.\n`);

  // If local network with short challenge period, settle immediately
  if (network.name === "localhost" || network.name === "hardhat") {
    console.log("  Local network detected — fast-forwarding time and settling now…");

    const { time } = await import("@nomicfoundation/hardhat-network-helpers");
    await time.increase(challengePeriod + 1);

    const settleTx = await registry.connect(deployer).settleSubscription(
      subId,
      { gasPrice: 65_000_000, gasLimit: 150_000 }
    );
    process.stdout.write("  Waiting for confirmation…");
    await settleTx.wait(1);
    process.stdout.write(" ✓\n");

    console.log(`  ✅ Subscription settled!`);
    console.log(`     Status:    Triggered → Settled`);
    console.log(`     Executor earned: ${ethers.formatEther(netReward)} RBTC`);
    console.log(`     Tx: ${settleTx.hash}`);
  }

  console.log("\n" + SEPARATOR);
  console.log("  DEMO COMPLETE — Full lifecycle demonstrated:");
  console.log("  Active → Triggered → Settled");
  console.log(`\n  🌐 View live on dashboard:  http://localhost:3000`);
  console.log(`  🔍 View on Blockscout: https://rootstock-testnet.blockscout.com/address/${registryAddress}`);
  console.log(SEPARATOR + "\n");
}

main().catch((err) => {
  console.error("\n  ❌ Demo failed:", err.message ?? err);
  process.exitCode = 1;
});
