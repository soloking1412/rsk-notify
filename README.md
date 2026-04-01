# rsk-notify

On-chain event subscription primitive for Rootstock (RSK). Developers register event conditions on-chain and attach RBTC rewards. Executors stake to claim event detection and earn rewards after a challenge period — no centralized oracle required.

**Deployed:** [`0xBFd4ebe32329d76C08f4B3fc40f755052eC84873`](https://rootstock-testnet.blockscout.com/address/0xBFd4ebe32329d76C08f4B3fc40f755052eC84873#code) on RSK Testnet (chain 31)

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

## Creating a Subscription

```typescript
import { ethers } from "ethers";

const registry = new ethers.Contract(REGISTRY_ADDRESS, abi, signer);

const tx = await registry.createSubscription(
  "0x542FDA317318eBf1d3DEAf76E0B632741A7e677d", // target contract (must be deployed)
  ethers.keccak256(ethers.toUtf8Bytes("Transfer(address,address,uint256)")),
  ethers.keccak256(ethers.toUtf8Bytes("to=0xMyAddress")), // off-chain condition hash
  Math.floor(Date.now() / 1000) + 86400,                 // expiry timestamp
  ethers.ZeroAddress,                                     // allowedExecutor (0x0 = open)
  { value: ethers.parseEther("0.01") }                   // RBTC reward
);

const receipt = await tx.wait();
// Parse SubscriptionCreated event for the subscription ID
```

## Contract Reference

### `createSubscription(targetContract, eventSignatureHash, conditionHash, expiry, allowedExecutor) payable → id`

Creates a new subscription. Locks RBTC as executor reward (1% protocol fee deducted). `allowedExecutor = address(0)` is permissionless.

### `triggerSubscription(id, triggerProof) payable`

Executor reports the event occurred. Requires `msg.value >= getExecutorStakeRequired(id)` (5% of reward). `triggerProof` is ABI-encoded `(txHash, blockNumber)`.

### `settleSubscription(id)`

Callable by anyone after challenge period. Credits `reward + stake` to `claimableBalance[executor]`.

### `disputeTrigger(id)`

Subscriber disputes within the challenge period. Slashes executor stake — credits `reward + stake` to `claimableBalance[subscriber]`.

### `cancelSubscription(id)`

Subscriber cancels an active subscription. Credits refund to `claimableBalance[subscriber]`.

### `expireSubscription(id)`

Anyone can call after expiry. Credits refund to `claimableBalance[subscriber]`.

### `withdraw()`

Pulls claimable RBTC to `msg.sender`. All refunds and rewards require an explicit `withdraw()` call.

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
