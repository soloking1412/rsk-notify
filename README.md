# rsk-notify

**On-chain event subscription and automation primitive for Rootstock (RSK).**

rsk-notify lets developers register event-based conditions on-chain and attach RBTC reward incentives. When matching contract events occur, third-party executors trigger the subscriptions and earn rewards after a challenge period.

## Architecture

### On-Chain: Subscription State Machine

```
Active → Triggered    (executor reports event)
Triggered → Settled   (executor collects reward after challenge period)
Triggered → Cancelled (subscriber disputes within challenge period → full refund)
Active → Expired      (anyone expires after expiry timestamp → refunds subscriber)
Active → Cancelled    (subscriber cancels voluntarily → full refund)
```

### Off-Chain: TypeScript Watcher Daemon

Polls RSK via `eth_getLogs`, calls `triggerSubscription` on match, then `settleSubscription` after the challenge period.

## Quick Start

### Prerequisites

- Node.js 20+
- An RSK testnet wallet with tRBTC ([faucet](https://faucet.rootstock.io/))

### Install

```bash
git clone <repo>
cd rsk-notify
npm install
```

### Compile

```bash
npm run compile
# Generates TypeChain types in typechain-types/
```

### Test

```bash
npm test
# All tests should pass

REPORT_GAS=true npm test
# With gas usage report
```

### Deploy to RSK Testnet

```bash
cp .env.example .env
# Edit .env: set DEPLOYER_PRIVATE_KEY (funded with tRBTC)

npm run deploy:testnet
# Output: EventSubscriptionRegistry deployed to: 0x...
# Saves deployment info to deployments/rskTestnet.json
```

### Verify on Blockscout

```bash
npx hardhat verify --network rskTestnet <CONTRACT_ADDRESS> <CHALLENGE_PERIOD_SECONDS> <OWNER_ADDRESS>
```

### Run Watcher Daemon

```bash
# After deployment, set REGISTRY_ADDRESS and EXECUTOR_PRIVATE_KEY in .env
cp config/subscriptions.example.yaml config/subscriptions.yaml
# Edit subscriptions.yaml: add your target contracts and subscriptionIds

npm run watcher
```

### Docker Compose (Local Development)

```bash
# Terminal 1: start local node
docker compose up hardhat-node

# Terminal 2: deploy contracts
docker compose run --rm deploy

# Copy deployed address from deployments/localhost.json into .env
# Then start the watcher:
docker compose up watcher
```

## Creating a Subscription

You can create a subscription programmatically:

```typescript
import { ethers } from "ethers";

const registry = new ethers.Contract(REGISTRY_ADDRESS, abi, signer);

const tx = await registry.createSubscription(
  "0x542FDA317318eBf1d3DEAf76E0B632741A7e677d", // target contract (WRBTC)
  ethers.keccak256(ethers.toUtf8Bytes("Transfer(address,address,uint256)")),
  ethers.keccak256(ethers.toUtf8Bytes("to=0xMyAddress")), // off-chain condition hash
  Math.floor(Date.now() / 1000) + 86400,                 // expires in 24 hours
  { value: ethers.parseEther("0.01") }                   // RBTC reward
);

const receipt = await tx.wait();
// Parse SubscriptionCreated event for the subscription ID
```

## Contract Reference

### `createSubscription(targetContract, eventSignatureHash, conditionHash, expiry) payable → id`

Creates a new subscription. Locks RBTC as executor reward (1% protocol fee deducted at creation).

### `triggerSubscription(id, triggerProof)`

Executor reports that the event has occurred. `triggerProof` is ABI-encoded `(txHash, blockNumber)` for off-chain verification.

### `settleSubscription(id)`

Executor collects reward after the challenge period elapses.

### `disputeTrigger(id)`

Subscriber disputes a trigger within the challenge period. Gets full refund.

### `cancelSubscription(id)`

Subscriber cancels an active subscription. Gets full refund.

### `expireSubscription(id)`

Anyone can call after the subscription's expiry. Refunds subscriber.

## Security

- **ReentrancyGuard** on all ETH-transferring functions
- **Checks-Effects-Interactions** pattern throughout
- **Pull-based settlement**: executor initiates reward collection
- **Challenge period**: subscriber has a window to dispute false triggers
- **Custom errors**: gas-efficient reverts
- **`evmVersion: "london"`**: prevents `PUSH0` opcode incompatibility with RSK VM

## RSK Notes

- RSK does **not** support EIP-1559. All transactions use explicit `gasPrice` (legacy type-0).
- RSK's `eth_getLogs` may limit block range. The watcher paginates in 100-block chunks.
- Minimum gas price on RSK: `0.06 Gwei`. This project uses `0.065 Gwei`.
- RSK block time: ~30 seconds. Default polling interval: 15 seconds.

## License

MIT
