import { ethers, network } from "hardhat";
import * as fs from "fs";
import * as path from "path";

async function main() {
  const [deployer] = await ethers.getSigners();
  console.log("Deploying EventSubscriptionRegistry...");
  console.log("Network:", network.name);
  console.log("Deployer:", deployer.address);

  const balance = await ethers.provider.getBalance(deployer.address);
  console.log("Deployer balance:", ethers.formatEther(balance), "RBTC");

  // 1 hour challenge period on mainnet/testnet; 60 seconds for local testing
  const challengePeriod =
    network.name === "hardhat" || network.name === "localhost" ? 60 : 3600;

  const Factory = await ethers.getContractFactory("EventSubscriptionRegistry");
  const registry = await Factory.deploy(challengePeriod, deployer.address);
  await registry.waitForDeployment();

  const address = await registry.getAddress();
  const deployTx = registry.deploymentTransaction();
  const receipt = await deployTx?.wait(1);

  console.log("\nEventSubscriptionRegistry deployed!");
  console.log("  Address:          ", address);
  console.log("  Block:            ", receipt?.blockNumber);
  console.log("  Challenge period: ", challengePeriod, "seconds");
  console.log("  Owner:            ", deployer.address);

  // Persist deployment info
  const deploymentsDir = path.join(__dirname, "..", "deployments");
  if (!fs.existsSync(deploymentsDir)) {
    fs.mkdirSync(deploymentsDir, { recursive: true });
  }

  const deployment = {
    address,
    network: network.name,
    chainId: network.config.chainId,
    blockNumber: receipt?.blockNumber,
    deployedAt: new Date().toISOString(),
    constructorArgs: {
      challengePeriod,
      owner: deployer.address,
    },
  };

  const deploymentPath = path.join(deploymentsDir, `${network.name}.json`);
  fs.writeFileSync(deploymentPath, JSON.stringify(deployment, null, 2));
  console.log("\nDeployment saved to:", deploymentPath);

  // Print verification command
  console.log("\nTo verify on Blockscout:");
  console.log(
    `npx hardhat verify --network ${network.name} ${address} ${challengePeriod} ${deployer.address}`
  );
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
