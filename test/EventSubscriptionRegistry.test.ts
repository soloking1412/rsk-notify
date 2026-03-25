import { expect } from "chai";
import { ethers } from "hardhat";
import { loadFixture, time } from "@nomicfoundation/hardhat-network-helpers";
import { EventSubscriptionRegistry } from "../typechain-types";
import { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";

// ============================================================
// Helpers
// ============================================================

const ONE_HOUR = 3600;
const ONE_DAY = 86400;
const MIN_REWARD = 1_000n; // wei
const FEE_BPS = 100n;
const BPS_DENOMINATOR = 10_000n;

function calcFee(amount: bigint): bigint {
  return (amount * FEE_BPS) / BPS_DENOMINATOR;
}

function calcNetReward(amount: bigint): bigint {
  return amount - calcFee(amount);
}

// keccak256("Transfer(address,address,uint256)")
const TRANSFER_SIG_HASH = ethers.keccak256(
  ethers.toUtf8Bytes("Transfer(address,address,uint256)")
);

const CONDITION_HASH = ethers.keccak256(ethers.toUtf8Bytes("amount>1000"));

// Opaque proof bytes (ABI-encoded txHash + blockNumber)
const TRIGGER_PROOF = ethers.AbiCoder.defaultAbiCoder().encode(
  ["bytes32", "uint256"],
  [ethers.ZeroHash, 100n]
);

// ============================================================
// Fixture
// ============================================================

async function deployFixture() {
  const [owner, subscriber, executor, other] =
    await ethers.getSigners();

  const Factory = await ethers.getContractFactory("EventSubscriptionRegistry");
  const registry = (await Factory.deploy(
    ONE_HOUR,
    owner.address
  )) as EventSubscriptionRegistry;

  await registry.waitForDeployment();

  const targetContract = other.address; // arbitrary non-zero address

  return { registry, owner, subscriber, executor, other, targetContract };
}

// Helper: create a subscription and return its ID
async function createSub(
  registry: EventSubscriptionRegistry,
  subscriber: HardhatEthersSigner,
  targetContract: string,
  value: bigint = ethers.parseEther("0.01")
): Promise<bigint> {
  const expiry = (await time.latest()) + ONE_DAY;
  const tx = await registry
    .connect(subscriber)
    .createSubscription(targetContract, TRANSFER_SIG_HASH, CONDITION_HASH, expiry, {
      value,
    });
  const receipt = await tx.wait();
  const event = receipt?.logs
    .map((log) => {
      try {
        return registry.interface.parseLog(log);
      } catch {
        return null;
      }
    })
    .find((e) => e?.name === "SubscriptionCreated");
  return event?.args.id as bigint;
}

// ============================================================
// Tests
// ============================================================

describe("EventSubscriptionRegistry", function () {
  // ----------------------------------------------------------
  // Deployment
  // ----------------------------------------------------------
  describe("Deployment", function () {
    it("sets the correct owner", async function () {
      const { registry, owner } = await loadFixture(deployFixture);
      expect(await registry.owner()).to.equal(owner.address);
    });

    it("sets the correct initial challenge period", async function () {
      const { registry } = await loadFixture(deployFixture);
      expect(await registry.challengePeriod()).to.equal(ONE_HOUR);
    });

    it("reverts when challenge period is zero", async function () {
      const [owner] = await ethers.getSigners();
      const Factory = await ethers.getContractFactory("EventSubscriptionRegistry");
      await expect(Factory.deploy(0, owner.address)).to.be.revertedWithCustomError(
        await Factory.deploy(1, owner.address),
        "InvalidChallengePeriod"
      );
    });

    it("accumulated fees start at zero", async function () {
      const { registry } = await loadFixture(deployFixture);
      expect(await registry.accumulatedFees()).to.equal(0n);
    });
  });

  // ----------------------------------------------------------
  // createSubscription
  // ----------------------------------------------------------
  describe("createSubscription", function () {
    it("creates a subscription and emits SubscriptionCreated", async function () {
      const { registry, subscriber, targetContract } = await loadFixture(deployFixture);
      const value = ethers.parseEther("0.01");
      const expiry = (await time.latest()) + ONE_DAY;

      await expect(
        registry
          .connect(subscriber)
          .createSubscription(targetContract, TRANSFER_SIG_HASH, CONDITION_HASH, expiry, {
            value,
          })
      )
        .to.emit(registry, "SubscriptionCreated")
        .withArgs(1n, subscriber.address, targetContract, TRANSFER_SIG_HASH, calcNetReward(value), expiry);
    });

    it("assigns sequential IDs starting at 1", async function () {
      const { registry, subscriber, targetContract } = await loadFixture(deployFixture);
      const value = ethers.parseEther("0.01");
      const expiry = (await time.latest()) + ONE_DAY;

      const id1 = await createSub(registry, subscriber, targetContract, value);
      const id2 = await createSub(registry, subscriber, targetContract, value);
      expect(id1).to.equal(1n);
      expect(id2).to.equal(2n);
    });

    it("stores net reward (after 1% fee)", async function () {
      const { registry, subscriber, targetContract } = await loadFixture(deployFixture);
      const value = ethers.parseEther("0.01");
      const id = await createSub(registry, subscriber, targetContract, value);
      const sub = await registry.getSubscription(id);
      expect(sub.reward).to.equal(calcNetReward(value));
    });

    it("accumulates protocol fee", async function () {
      const { registry, subscriber, targetContract } = await loadFixture(deployFixture);
      const value = ethers.parseEther("0.01");
      await createSub(registry, subscriber, targetContract, value);
      expect(await registry.accumulatedFees()).to.equal(calcFee(value));
    });

    it("adds subscription to subscriber's list", async function () {
      const { registry, subscriber, targetContract } = await loadFixture(deployFixture);
      const id = await createSub(registry, subscriber, targetContract);
      const ids = await registry.getSubscriberSubscriptions(subscriber.address);
      expect(ids).to.include(id);
    });

    it("reverts on zero-address target contract", async function () {
      const { registry, subscriber } = await loadFixture(deployFixture);
      const expiry = (await time.latest()) + ONE_DAY;
      await expect(
        registry
          .connect(subscriber)
          .createSubscription(
            ethers.ZeroAddress,
            TRANSFER_SIG_HASH,
            CONDITION_HASH,
            expiry,
            { value: ethers.parseEther("0.01") }
          )
      ).to.be.revertedWithCustomError(registry, "InvalidTargetContract");
    });

    it("reverts when expiry is in the past", async function () {
      const { registry, subscriber, targetContract } = await loadFixture(deployFixture);
      const pastExpiry = (await time.latest()) - 1;
      await expect(
        registry
          .connect(subscriber)
          .createSubscription(targetContract, TRANSFER_SIG_HASH, CONDITION_HASH, pastExpiry, {
            value: ethers.parseEther("0.01"),
          })
      ).to.be.revertedWithCustomError(registry, "InvalidExpiry");
    });

    it("reverts when expiry equals current timestamp", async function () {
      const { registry, subscriber, targetContract } = await loadFixture(deployFixture);
      const now = await time.latest();
      await expect(
        registry
          .connect(subscriber)
          .createSubscription(targetContract, TRANSFER_SIG_HASH, CONDITION_HASH, now, {
            value: ethers.parseEther("0.01"),
          })
      ).to.be.revertedWithCustomError(registry, "InvalidExpiry");
    });

    it("reverts when reward is below minimum", async function () {
      const { registry, subscriber, targetContract } = await loadFixture(deployFixture);
      const expiry = (await time.latest()) + ONE_DAY;
      await expect(
        registry
          .connect(subscriber)
          .createSubscription(targetContract, TRANSFER_SIG_HASH, CONDITION_HASH, expiry, {
            value: MIN_REWARD - 1n,
          })
      ).to.be.revertedWithCustomError(registry, "InsufficientReward");
    });

    it("accepts exactly the minimum reward", async function () {
      const { registry, subscriber, targetContract } = await loadFixture(deployFixture);
      const expiry = (await time.latest()) + ONE_DAY;
      await expect(
        registry
          .connect(subscriber)
          .createSubscription(targetContract, TRANSFER_SIG_HASH, CONDITION_HASH, expiry, {
            value: MIN_REWARD,
          })
      ).not.to.be.reverted;
    });

    it("subscription status is Active after creation", async function () {
      const { registry, subscriber, targetContract } = await loadFixture(deployFixture);
      const id = await createSub(registry, subscriber, targetContract);
      const sub = await registry.getSubscription(id);
      expect(sub.status).to.equal(0); // Status.Active = 0
    });
  });

  // ----------------------------------------------------------
  // triggerSubscription
  // ----------------------------------------------------------
  describe("triggerSubscription", function () {
    it("transitions status to Triggered and emits event", async function () {
      const { registry, subscriber, executor, targetContract } = await loadFixture(deployFixture);
      const id = await createSub(registry, subscriber, targetContract);

      await expect(
        registry.connect(executor).triggerSubscription(id, TRIGGER_PROOF)
      )
        .to.emit(registry, "SubscriptionTriggered")
        .withArgs(id, executor.address, TRIGGER_PROOF, await time.latest() + 1);
    });

    it("records executor and triggeredAt", async function () {
      const { registry, subscriber, executor, targetContract } = await loadFixture(deployFixture);
      const id = await createSub(registry, subscriber, targetContract);
      const tx = await registry.connect(executor).triggerSubscription(id, TRIGGER_PROOF);
      const receipt = await tx.wait();
      const block = await ethers.provider.getBlock(receipt!.blockNumber);

      const sub = await registry.getSubscription(id);
      expect(sub.executor).to.equal(executor.address);
      expect(sub.triggeredAt).to.equal(block!.timestamp);
      expect(sub.status).to.equal(1); // Status.Triggered = 1
    });

    it("reverts if subscription is not Active", async function () {
      const { registry, subscriber, executor, targetContract } = await loadFixture(deployFixture);
      const id = await createSub(registry, subscriber, targetContract);
      await registry.connect(executor).triggerSubscription(id, TRIGGER_PROOF);

      await expect(
        registry.connect(executor).triggerSubscription(id, TRIGGER_PROOF)
      ).to.be.revertedWithCustomError(registry, "WrongStatus");
    });

    it("reverts if subscription has expired", async function () {
      const { registry, subscriber, executor, targetContract } = await loadFixture(deployFixture);
      const id = await createSub(registry, subscriber, targetContract);
      await time.increase(ONE_DAY + 1);

      await expect(
        registry.connect(executor).triggerSubscription(id, TRIGGER_PROOF)
      ).to.be.revertedWithCustomError(registry, "AlreadyExpired");
    });

    it("does not transfer ETH during trigger", async function () {
      const { registry, subscriber, executor, targetContract } = await loadFixture(deployFixture);
      const id = await createSub(registry, subscriber, targetContract);
      const balanceBefore = await ethers.provider.getBalance(executor.address);
      await registry.connect(executor).triggerSubscription(id, TRIGGER_PROOF);
      const balanceAfter = await ethers.provider.getBalance(executor.address);
      // Balance should decrease only by gas cost, not increase
      expect(balanceAfter).to.be.lessThan(balanceBefore);
    });
  });

  // ----------------------------------------------------------
  // settleSubscription
  // ----------------------------------------------------------
  describe("settleSubscription", function () {
    it("pays executor reward after challenge period and emits SubscriptionSettled", async function () {
      const { registry, subscriber, executor, targetContract } = await loadFixture(deployFixture);
      const value = ethers.parseEther("0.01");
      const id = await createSub(registry, subscriber, targetContract, value);
      await registry.connect(executor).triggerSubscription(id, TRIGGER_PROOF);

      await time.increase(ONE_HOUR + 1);

      const balanceBefore = await ethers.provider.getBalance(executor.address);
      const netReward = calcNetReward(value);

      await expect(registry.connect(executor).settleSubscription(id))
        .to.emit(registry, "SubscriptionSettled")
        .withArgs(id, executor.address, netReward);

      const balanceAfter = await ethers.provider.getBalance(executor.address);
      // Net increase after gas should be close to netReward
      expect(balanceAfter - balanceBefore).to.be.closeTo(netReward, ethers.parseEther("0.001"));
    });

    it("sets status to Settled", async function () {
      const { registry, subscriber, executor, targetContract } = await loadFixture(deployFixture);
      const id = await createSub(registry, subscriber, targetContract);
      await registry.connect(executor).triggerSubscription(id, TRIGGER_PROOF);
      await time.increase(ONE_HOUR + 1);
      await registry.connect(executor).settleSubscription(id);

      const sub = await registry.getSubscription(id);
      expect(sub.status).to.equal(2); // Status.Settled = 2
    });

    it("reverts if challenge period has not elapsed", async function () {
      const { registry, subscriber, executor, targetContract } = await loadFixture(deployFixture);
      const id = await createSub(registry, subscriber, targetContract);
      await registry.connect(executor).triggerSubscription(id, TRIGGER_PROOF);

      // Only half the challenge period has elapsed
      await time.increase(ONE_HOUR / 2);

      await expect(
        registry.connect(executor).settleSubscription(id)
      ).to.be.revertedWithCustomError(registry, "ChallengePeriodNotElapsed");
    });

    it("reverts if subscription is not in Triggered status", async function () {
      const { registry, subscriber, executor, targetContract } = await loadFixture(deployFixture);
      const id = await createSub(registry, subscriber, targetContract);

      await expect(
        registry.connect(executor).settleSubscription(id)
      ).to.be.revertedWithCustomError(registry, "WrongStatus");
    });

    it("can be called by anyone (not just the executor) after challenge period", async function () {
      const { registry, subscriber, executor, other, targetContract } = await loadFixture(deployFixture);
      const id = await createSub(registry, subscriber, targetContract);
      await registry.connect(executor).triggerSubscription(id, TRIGGER_PROOF);
      await time.increase(ONE_HOUR + 1);

      // 'other' can call settle — reward still goes to sub.executor
      await expect(
        registry.connect(other).settleSubscription(id)
      ).to.emit(registry, "SubscriptionSettled");
    });
  });

  // ----------------------------------------------------------
  // disputeTrigger
  // ----------------------------------------------------------
  describe("disputeTrigger", function () {
    it("refunds subscriber and emits SubscriptionDisputed + SubscriptionCancelled", async function () {
      const { registry, subscriber, executor, targetContract } = await loadFixture(deployFixture);
      const value = ethers.parseEther("0.01");
      const id = await createSub(registry, subscriber, targetContract, value);
      await registry.connect(executor).triggerSubscription(id, TRIGGER_PROOF);

      const balanceBefore = await ethers.provider.getBalance(subscriber.address);

      await expect(registry.connect(subscriber).disputeTrigger(id))
        .to.emit(registry, "SubscriptionDisputed")
        .withArgs(id, subscriber.address)
        .and.to.emit(registry, "SubscriptionCancelled")
        .withArgs(id, subscriber.address);

      const balanceAfter = await ethers.provider.getBalance(subscriber.address);
      expect(balanceAfter - balanceBefore).to.be.closeTo(
        calcNetReward(value),
        ethers.parseEther("0.001")
      );
    });

    it("sets status to Cancelled", async function () {
      const { registry, subscriber, executor, targetContract } = await loadFixture(deployFixture);
      const id = await createSub(registry, subscriber, targetContract);
      await registry.connect(executor).triggerSubscription(id, TRIGGER_PROOF);
      await registry.connect(subscriber).disputeTrigger(id);

      const sub = await registry.getSubscription(id);
      expect(sub.status).to.equal(4); // Status.Cancelled = 4
    });

    it("reverts if caller is not the subscriber", async function () {
      const { registry, subscriber, executor, other, targetContract } = await loadFixture(deployFixture);
      const id = await createSub(registry, subscriber, targetContract);
      await registry.connect(executor).triggerSubscription(id, TRIGGER_PROOF);

      await expect(
        registry.connect(other).disputeTrigger(id)
      ).to.be.revertedWithCustomError(registry, "NotSubscriber");
    });

    it("reverts if challenge period has already elapsed", async function () {
      const { registry, subscriber, executor, targetContract } = await loadFixture(deployFixture);
      const id = await createSub(registry, subscriber, targetContract);
      await registry.connect(executor).triggerSubscription(id, TRIGGER_PROOF);
      await time.increase(ONE_HOUR + 1);

      await expect(
        registry.connect(subscriber).disputeTrigger(id)
      ).to.be.revertedWithCustomError(registry, "ChallengePeriodElapsed");
    });

    it("reverts if subscription is not in Triggered status", async function () {
      const { registry, subscriber, targetContract } = await loadFixture(deployFixture);
      const id = await createSub(registry, subscriber, targetContract);

      await expect(
        registry.connect(subscriber).disputeTrigger(id)
      ).to.be.revertedWithCustomError(registry, "WrongStatus");
    });
  });

  // ----------------------------------------------------------
  // cancelSubscription
  // ----------------------------------------------------------
  describe("cancelSubscription", function () {
    it("refunds subscriber and emits SubscriptionCancelled", async function () {
      const { registry, subscriber, targetContract } = await loadFixture(deployFixture);
      const value = ethers.parseEther("0.01");
      const id = await createSub(registry, subscriber, targetContract, value);

      const balanceBefore = await ethers.provider.getBalance(subscriber.address);

      await expect(registry.connect(subscriber).cancelSubscription(id))
        .to.emit(registry, "SubscriptionCancelled")
        .withArgs(id, subscriber.address);

      const balanceAfter = await ethers.provider.getBalance(subscriber.address);
      expect(balanceAfter - balanceBefore).to.be.closeTo(
        calcNetReward(value),
        ethers.parseEther("0.001")
      );
    });

    it("sets status to Cancelled", async function () {
      const { registry, subscriber, targetContract } = await loadFixture(deployFixture);
      const id = await createSub(registry, subscriber, targetContract);
      await registry.connect(subscriber).cancelSubscription(id);

      const sub = await registry.getSubscription(id);
      expect(sub.status).to.equal(4); // Status.Cancelled = 4
    });

    it("reverts if caller is not the subscriber", async function () {
      const { registry, subscriber, other, targetContract } = await loadFixture(deployFixture);
      const id = await createSub(registry, subscriber, targetContract);

      await expect(
        registry.connect(other).cancelSubscription(id)
      ).to.be.revertedWithCustomError(registry, "NotSubscriber");
    });

    it("reverts if subscription is not Active", async function () {
      const { registry, subscriber, executor, targetContract } = await loadFixture(deployFixture);
      const id = await createSub(registry, subscriber, targetContract);
      await registry.connect(executor).triggerSubscription(id, TRIGGER_PROOF);

      await expect(
        registry.connect(subscriber).cancelSubscription(id)
      ).to.be.revertedWithCustomError(registry, "WrongStatus");
    });
  });

  // ----------------------------------------------------------
  // expireSubscription
  // ----------------------------------------------------------
  describe("expireSubscription", function () {
    it("refunds subscriber and emits SubscriptionExpired", async function () {
      const { registry, subscriber, other, targetContract } = await loadFixture(deployFixture);
      const value = ethers.parseEther("0.01");
      const id = await createSub(registry, subscriber, targetContract, value);

      await time.increase(ONE_DAY + 1);

      const balanceBefore = await ethers.provider.getBalance(subscriber.address);

      // Anyone can call expireSubscription
      await expect(registry.connect(other).expireSubscription(id))
        .to.emit(registry, "SubscriptionExpired")
        .withArgs(id);

      const balanceAfter = await ethers.provider.getBalance(subscriber.address);
      expect(balanceAfter - balanceBefore).to.equal(calcNetReward(value));
    });

    it("sets status to Expired", async function () {
      const { registry, subscriber, other, targetContract } = await loadFixture(deployFixture);
      const id = await createSub(registry, subscriber, targetContract);
      await time.increase(ONE_DAY + 1);
      await registry.connect(other).expireSubscription(id);

      const sub = await registry.getSubscription(id);
      expect(sub.status).to.equal(5); // Status.Expired = 5
    });

    it("reverts if subscription has not yet expired", async function () {
      const { registry, subscriber, other, targetContract } = await loadFixture(deployFixture);
      const id = await createSub(registry, subscriber, targetContract);

      await expect(
        registry.connect(other).expireSubscription(id)
      ).to.be.revertedWithCustomError(registry, "NotExpired");
    });

    it("reverts if subscription is not Active", async function () {
      const { registry, subscriber, targetContract } = await loadFixture(deployFixture);
      const id = await createSub(registry, subscriber, targetContract);
      await registry.connect(subscriber).cancelSubscription(id);
      await time.increase(ONE_DAY + 1);

      await expect(
        registry.connect(subscriber).expireSubscription(id)
      ).to.be.revertedWithCustomError(registry, "WrongStatus");
    });
  });

  // ----------------------------------------------------------
  // withdrawFees
  // ----------------------------------------------------------
  describe("withdrawFees", function () {
    it("owner receives accumulated protocol fees", async function () {
      const { registry, owner, subscriber, targetContract } = await loadFixture(deployFixture);
      const value = ethers.parseEther("0.01");
      await createSub(registry, subscriber, targetContract, value);
      await createSub(registry, subscriber, targetContract, value);

      const expectedFees = calcFee(value) * 2n;
      const balanceBefore = await ethers.provider.getBalance(owner.address);

      await expect(registry.connect(owner).withdrawFees())
        .to.emit(registry, "FeesWithdrawn")
        .withArgs(owner.address, expectedFees);

      const balanceAfter = await ethers.provider.getBalance(owner.address);
      expect(balanceAfter - balanceBefore).to.be.closeTo(
        expectedFees,
        ethers.parseEther("0.001")
      );
    });

    it("resets accumulated fees to zero", async function () {
      const { registry, owner, subscriber, targetContract } = await loadFixture(deployFixture);
      await createSub(registry, subscriber, targetContract);
      await registry.connect(owner).withdrawFees();
      expect(await registry.accumulatedFees()).to.equal(0n);
    });

    it("reverts if caller is not the owner", async function () {
      const { registry, subscriber, targetContract } = await loadFixture(deployFixture);
      await createSub(registry, subscriber, targetContract);

      await expect(
        registry.connect(subscriber).withdrawFees()
      ).to.be.revertedWithCustomError(registry, "OwnableUnauthorizedAccount");
    });

    it("reverts if there are no fees to withdraw", async function () {
      const { registry, owner } = await loadFixture(deployFixture);
      await expect(
        registry.connect(owner).withdrawFees()
      ).to.be.revertedWithCustomError(registry, "NoFeesToWithdraw");
    });
  });

  // ----------------------------------------------------------
  // updateChallengePeriod
  // ----------------------------------------------------------
  describe("updateChallengePeriod", function () {
    it("updates challenge period and emits ChallengePeriodUpdated", async function () {
      const { registry, owner } = await loadFixture(deployFixture);
      const newPeriod = ONE_HOUR * 2;

      await expect(registry.connect(owner).updateChallengePeriod(newPeriod))
        .to.emit(registry, "ChallengePeriodUpdated")
        .withArgs(newPeriod);

      expect(await registry.challengePeriod()).to.equal(newPeriod);
    });

    it("reverts if caller is not the owner", async function () {
      const { registry, subscriber } = await loadFixture(deployFixture);
      await expect(
        registry.connect(subscriber).updateChallengePeriod(ONE_HOUR * 2)
      ).to.be.revertedWithCustomError(registry, "OwnableUnauthorizedAccount");
    });

    it("reverts if new period is zero", async function () {
      const { registry, owner } = await loadFixture(deployFixture);
      await expect(
        registry.connect(owner).updateChallengePeriod(0)
      ).to.be.revertedWithCustomError(registry, "InvalidChallengePeriod");
    });
  });

  // ----------------------------------------------------------
  // Reentrancy Protection
  // ----------------------------------------------------------
  describe("Reentrancy Protection", function () {
    it("malicious executor cannot drain extra funds via re-entry on settle", async function () {
      const { registry, subscriber, targetContract } = await loadFixture(deployFixture);

      const MaliciousFactory = await ethers.getContractFactory("MaliciousReceiver");
      const malicious = await MaliciousFactory.deploy(await registry.getAddress());
      await malicious.waitForDeployment();

      const value = ethers.parseEther("0.01");
      const expiry = (await time.latest()) + ONE_DAY;
      const createTx = await registry
        .connect(subscriber)
        .createSubscription(targetContract, TRANSFER_SIG_HASH, CONDITION_HASH, expiry, {
          value,
        });
      const createReceipt = await createTx.wait();
      const createEvent = createReceipt?.logs
        .map((log) => {
          try { return registry.interface.parseLog(log); } catch { return null; }
        })
        .find((e) => e?.name === "SubscriptionCreated");
      const id = createEvent?.args.id as bigint;

      // Malicious contract acts as executor
      await malicious.trigger(id, TRIGGER_PROOF);
      await time.increase(ONE_HOUR + 1);

      const registryBalanceBefore = await ethers.provider.getBalance(await registry.getAddress());

      // settle() succeeds — re-entry inside receive() is silently rejected by ReentrancyGuard
      // The security invariant: registry pays out exactly netReward, not more
      await malicious.settle(id);

      const registryBalanceAfter = await ethers.provider.getBalance(await registry.getAddress());
      const netReward = calcNetReward(value);
      const fees = calcFee(value);

      // Registry should retain only accumulated fees (1%), not the executor's reward
      expect(registryBalanceBefore - registryBalanceAfter).to.equal(netReward);
      expect(registryBalanceAfter).to.equal(fees);

      // Subscription is now Settled — a second settle attempt must fail
      await expect(malicious.settle(id)).to.be.reverted;
    });

    it("malicious subscriber cannot re-enter cancelSubscription to drain extra funds", async function () {
      const { registry, targetContract } = await loadFixture(deployFixture);

      const MaliciousFactory = await ethers.getContractFactory("MaliciousReceiver");
      const malicious = await MaliciousFactory.deploy(await registry.getAddress());

      const value = ethers.parseEther("0.01");
      const expiry = (await time.latest()) + ONE_DAY;

      // Malicious contract creates subscription as subscriber
      await malicious.subscribe(targetContract, TRANSFER_SIG_HASH, CONDITION_HASH, expiry, {
        value,
      });

      const registryBalanceBefore = await ethers.provider.getBalance(await registry.getAddress());

      // cancel() succeeds — re-entry inside receive() is silently rejected
      await malicious.cancel(1n);

      const registryBalanceAfter = await ethers.provider.getBalance(await registry.getAddress());
      const netReward = calcNetReward(value);
      const fees = calcFee(value);

      // Registry paid back exactly netReward, retained only fees
      expect(registryBalanceBefore - registryBalanceAfter).to.equal(netReward);
      expect(registryBalanceAfter).to.equal(fees);

      // Subscription is now Cancelled — a second cancel attempt must fail
      await expect(malicious.cancel(1n)).to.be.reverted;
    });
  });

  // ----------------------------------------------------------
  // View Functions
  // ----------------------------------------------------------
  describe("View Functions", function () {
    it("getSubscription returns zero-valued struct for non-existent ID", async function () {
      const { registry } = await loadFixture(deployFixture);
      const sub = await registry.getSubscription(999n);
      expect(sub.id).to.equal(0n);
      expect(sub.subscriber).to.equal(ethers.ZeroAddress);
    });

    it("getSubscriberSubscriptions returns all IDs for a subscriber", async function () {
      const { registry, subscriber, targetContract } = await loadFixture(deployFixture);
      const id1 = await createSub(registry, subscriber, targetContract);
      const id2 = await createSub(registry, subscriber, targetContract);

      const ids = await registry.getSubscriberSubscriptions(subscriber.address);
      expect(ids.length).to.equal(2);
      expect(ids).to.include(id1);
      expect(ids).to.include(id2);
    });
  });
});
