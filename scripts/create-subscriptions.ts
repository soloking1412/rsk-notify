/**
 * create-subscriptions.ts
 *
 * Reads config/subscriptions.yaml, calls createSubscription() on-chain for
 * each entry that has no subscriptionId yet, then prints the IDs to paste
 * back into the YAML.
 *
 * Usage:
 *   npx hardhat run scripts/create-subscriptions.ts --network rskTestnet
 */
import { ethers, network } from "hardhat";
import * as fs from "fs";
import * as path from "path";
import * as yaml from "js-yaml";

interface SubscriptionEntry {
  id: string;
  targetContract: string;
  eventSignature: string;
  subscriptionId?: number | null;
}

interface SubscriptionsFile {
  subscriptions: SubscriptionEntry[];
}

async function main() {
  const [deployer] = await ethers.getSigners();

  // Load registry address from deployments/
  const deploymentPath = path.join(__dirname, "..", "deployments", `${network.name}.json`);
  if (!fs.existsSync(deploymentPath)) {
    throw new Error(`No deployment for "${network.name}". Run deploy.ts first.`);
  }
  const { address: registryAddress } = JSON.parse(fs.readFileSync(deploymentPath, "utf8"));

  const registry = await ethers.getContractAt("EventSubscriptionRegistry", registryAddress);
  console.log("Registry:", registryAddress);
  console.log("Caller:  ", deployer.address);

  // Load subscriptions YAML
  const yamlPath = path.join(__dirname, "..", "config", "subscriptions.yaml");
  const raw = yaml.load(fs.readFileSync(yamlPath, "utf8")) as SubscriptionsFile;

  // Reward per subscription: 0.0001 RBTC (cheap for testnet)
  const REWARD = ethers.parseEther("0.0001");

  // Expiry: 30 days from now
  const EXPIRY = Math.floor(Date.now() / 1000) + 30 * 24 * 3600;

  const results: { id: string; subscriptionId: number }[] = [];

  for (const sub of raw.subscriptions) {
    if (sub.subscriptionId != null) {
      console.log(`\n[${sub.id}] already has subscriptionId=${sub.subscriptionId} — skipping`);
      continue;
    }

    const eventSigHash = ethers.keccak256(ethers.toUtf8Bytes(sub.eventSignature));
    // conditionHash: keccak256 of empty bytes (no extra conditions) for now
    const conditionHash = ethers.keccak256(ethers.toUtf8Bytes(""));

    console.log(`\n[${sub.id}] Creating subscription...`);
    console.log(`  target:    ${sub.targetContract}`);
    console.log(`  event:     ${sub.eventSignature}`);
    console.log(`  reward:    ${ethers.formatEther(REWARD)} RBTC`);

    const tx = await registry
      .connect(deployer)
      .createSubscription(sub.targetContract, eventSigHash, conditionHash, EXPIRY, {
        value: REWARD,
        gasPrice: 65_000_000, // RSK legacy tx
        gasLimit: 300_000,
      });

    const receipt = await tx.wait(1);
    const event = receipt?.logs
      .map((log) => {
        try { return registry.interface.parseLog(log); } catch { return null; }
      })
      .find((e) => e?.name === "SubscriptionCreated");

    const onChainId = Number(event?.args.id);
    const netReward = event?.args.reward as bigint;

    console.log(`  ✓ subscriptionId=${onChainId}  netReward=${ethers.formatEther(netReward)} RBTC`);
    results.push({ id: sub.id, subscriptionId: onChainId });

    // Update in-memory
    sub.subscriptionId = onChainId;
  }

  if (results.length === 0) {
    console.log("\nAll subscriptions already have IDs. Nothing to do.");
    return;
  }

  // Write updated YAML back
  const updatedYaml = yaml.dump(raw, { lineWidth: 120, noRefs: true });

  // Preserve the header comment block (yaml.dump strips it)
  const header = `# rsk-notify active subscriptions — RSK Testnet (chainId: 31)\n` +
    `# Registry: ${registryAddress}\n` +
    `#\n` +
    `# subscriptionIds filled by create-subscriptions.ts on ${new Date().toISOString()}\n\n`;

  fs.writeFileSync(yamlPath, header + updatedYaml, "utf8");
  console.log("\n✓ subscriptions.yaml updated with on-chain IDs");

  console.log("\n=== Summary ===");
  for (const r of results) {
    console.log(`  ${r.id}: subscriptionId=${r.subscriptionId}`);
  }
  console.log("\nNext: start the watcher with `npm run watcher`");
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
