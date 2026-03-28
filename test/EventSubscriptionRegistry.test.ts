import { expect } from "chai";
import { ethers } from "hardhat";
import { loadFixture, time } from "@nomicfoundation/hardhat-network-helpers";
import { EventSubscriptionRegistry } from "../typechain-types";
import { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";

const ONE_HOUR  = 3600;
const ONE_DAY   = 86400;
const MIN_CHALLENGE = 5 * 60;
const MAX_CHALLENGE = 30 * 24 * 3600;

const FEE_BPS            = 100n;
const EXECUTOR_STAKE_BPS = 500n;
const BPS_DENOMINATOR    = 10_000n;
const MIN_STAKE          = 100n;

function calcFee(amount: bigint): bigint {
  const fee = (amount * FEE_BPS) / BPS_DENOMINATOR;
  return fee === 0n && amount > 0n ? 1n : fee;
}

function calcNetReward(amount: bigint): bigint {
  return amount - calcFee(amount);
}

function calcStake(netReward: bigint): bigint {
  const stake = (netReward * EXECUTOR_STAKE_BPS) / BPS_DENOMINATOR;
  return stake < MIN_STAKE ? MIN_STAKE : stake;
}

const TRANSFER_SIG_HASH = ethers.keccak256(
  ethers.toUtf8Bytes("Transfer(address,address,uint256)")
);
const CONDITION_HASH = ethers.keccak256(ethers.toUtf8Bytes("amount>1000"));
const TRIGGER_PROOF = ethers.AbiCoder.defaultAbiCoder().encode(
  ["bytes32", "uint256"],
  [ethers.ZeroHash, 100n]
);

async function deployFixture() {
  const [owner, subscriber, executor, other] = await ethers.getSigners();

  const RegistryFactory = await ethers.getContractFactory("EventSubscriptionRegistry");
  const registry = (await RegistryFactory.deploy(
    ONE_HOUR,
    owner.address
  )) as EventSubscriptionRegistry;
  await registry.waitForDeployment();

  const MockTargetFactory = await ethers.getContractFactory("MockTarget");
  const mockTarget = await MockTargetFactory.deploy();
  await mockTarget.waitForDeployment();
  const targetContract = await mockTarget.getAddress();

  return { registry, owner, subscriber, executor, other, targetContract };
}

async function createSub(
  registry: EventSubscriptionRegistry,
  subscriber: HardhatEthersSigner,
  targetContract: string,
  value: bigint = ethers.parseEther("0.01"),
  allowedExecutor: string = ethers.ZeroAddress
): Promise<bigint> {
  const expiry = (await time.latest()) + ONE_DAY;
  const tx = await registry
    .connect(subscriber)
    .createSubscription(
      targetContract,
      TRANSFER_SIG_HASH,
      CONDITION_HASH,
      expiry,
      allowedExecutor,
      { value }
    );
  const receipt = await tx.wait();
  const event = receipt?.logs
    .map((log) => {
      try { return registry.interface.parseLog(log); } catch { return null; }
    })
    .find((e) => e?.name === "SubscriptionCreated");
  return event?.args.id as bigint;
}

async function triggerSub(
  registry: EventSubscriptionRegistry,
  executor: HardhatEthersSigner,
  id: bigint,
  proof: string = TRIGGER_PROOF
): Promise<void> {
  const stakeRequired = await registry.getExecutorStakeRequired(id);
  await registry
    .connect(executor)
    .triggerSubscription(id, proof, { value: stakeRequired });
}

describe("EventSubscriptionRegistry", function () {

  describe("Deployment", function () {
    it("sets the correct owner", async function () {
      const { registry, owner } = await loadFixture(deployFixture);
      expect(await registry.owner()).to.equal(owner.address);
    });

    it("sets the correct initial challenge period", async function () {
      const { registry } = await loadFixture(deployFixture);
      expect(await registry.challengePeriod()).to.equal(ONE_HOUR);
    });

    it("accumulated fees start at zero", async function () {
      const { registry } = await loadFixture(deployFixture);
      expect(await registry.accumulatedFees()).to.equal(0n);
    });

    it("totalLocked and totalClaimable start at zero", async function () {
      const { registry } = await loadFixture(deployFixture);
      expect(await registry.totalLocked()).to.equal(0n);
      expect(await registry.totalClaimable()).to.equal(0n);
    });

    it("reverts when challenge period is below MIN_CHALLENGE", async function () {
      const [owner] = await ethers.getSigners();
      const Factory = await ethers.getContractFactory("EventSubscriptionRegistry");
      const ref = await Factory.deploy(ONE_HOUR, owner.address);
      await ref.waitForDeployment();
      await expect(
        Factory.deploy(MIN_CHALLENGE - 1, owner.address)
      ).to.be.revertedWithCustomError(ref, "InvalidChallengePeriod");
    });

    it("reverts when challenge period is above MAX_CHALLENGE", async function () {
      const [owner] = await ethers.getSigners();
      const Factory = await ethers.getContractFactory("EventSubscriptionRegistry");
      const ref = await Factory.deploy(ONE_HOUR, owner.address);
      await ref.waitForDeployment();
      await expect(
        Factory.deploy(MAX_CHALLENGE + 1, owner.address)
      ).to.be.revertedWithCustomError(ref, "InvalidChallengePeriod");
    });

    it("accepts constructor with MIN_CHALLENGE exactly", async function () {
      const [owner] = await ethers.getSigners();
      const Factory = await ethers.getContractFactory("EventSubscriptionRegistry");
      await expect(Factory.deploy(MIN_CHALLENGE, owner.address)).not.to.be.reverted;
    });
  });

  describe("createSubscription", function () {
    it("creates a subscription and emits SubscriptionCreated", async function () {
      const { registry, subscriber, targetContract } = await loadFixture(deployFixture);
      const value = ethers.parseEther("0.01");
      const expiry = (await time.latest()) + ONE_DAY;

      await expect(
        registry
          .connect(subscriber)
          .createSubscription(
            targetContract,
            TRANSFER_SIG_HASH,
            CONDITION_HASH,
            expiry,
            ethers.ZeroAddress,
            { value }
          )
      )
        .to.emit(registry, "SubscriptionCreated")
        .withArgs(
          1n,
          subscriber.address,
          targetContract,
          TRANSFER_SIG_HASH,
          calcNetReward(value),
          expiry,
          ethers.ZeroAddress
        );
    });

    it("assigns sequential IDs starting at 1", async function () {
      const { registry, subscriber, targetContract } = await loadFixture(deployFixture);
      const id1 = await createSub(registry, subscriber, targetContract);
      const id2 = await createSub(registry, subscriber, targetContract);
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

    it("increases totalLocked by net reward", async function () {
      const { registry, subscriber, targetContract } = await loadFixture(deployFixture);
      const value = ethers.parseEther("0.01");
      await createSub(registry, subscriber, targetContract, value);
      expect(await registry.totalLocked()).to.equal(calcNetReward(value));
    });

    it("adds subscription to subscriber's list", async function () {
      const { registry, subscriber, targetContract } = await loadFixture(deployFixture);
      const id = await createSub(registry, subscriber, targetContract);
      const ids = await registry.getSubscriberSubscriptions(subscriber.address);
      expect(ids).to.include(id);
    });

    it("stores allowedExecutor on the subscription", async function () {
      const { registry, subscriber, executor, targetContract } = await loadFixture(deployFixture);
      const id = await createSub(
        registry, subscriber, targetContract,
        ethers.parseEther("0.01"), executor.address
      );
      const sub = await registry.getSubscription(id);
      expect(sub.allowedExecutor).to.equal(executor.address);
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
            ethers.ZeroAddress,
            { value: ethers.parseEther("0.01") }
          )
      ).to.be.revertedWithCustomError(registry, "InvalidTargetContract");
    });

    it("reverts when targetContract is an EOA", async function () {
      const { registry, subscriber, other } = await loadFixture(deployFixture);
      const expiry = (await time.latest()) + ONE_DAY;
      await expect(
        registry
          .connect(subscriber)
          .createSubscription(
            other.address,
            TRANSFER_SIG_HASH,
            CONDITION_HASH,
            expiry,
            ethers.ZeroAddress,
            { value: ethers.parseEther("0.01") }
          )
      ).to.be.revertedWithCustomError(registry, "TargetNotContract");
    });

    it("reverts when expiry is in the past", async function () {
      const { registry, subscriber, targetContract } = await loadFixture(deployFixture);
      const pastExpiry = (await time.latest()) - 1;
      await expect(
        registry
          .connect(subscriber)
          .createSubscription(
            targetContract,
            TRANSFER_SIG_HASH,
            CONDITION_HASH,
            pastExpiry,
            ethers.ZeroAddress,
            { value: ethers.parseEther("0.01") }
          )
      ).to.be.revertedWithCustomError(registry, "InvalidExpiry");
    });

    it("reverts when expiry equals current timestamp", async function () {
      const { registry, subscriber, targetContract } = await loadFixture(deployFixture);
      const now = await time.latest();
      await expect(
        registry
          .connect(subscriber)
          .createSubscription(
            targetContract,
            TRANSFER_SIG_HASH,
            CONDITION_HASH,
            now,
            ethers.ZeroAddress,
            { value: ethers.parseEther("0.01") }
          )
      ).to.be.revertedWithCustomError(registry, "InvalidExpiry");
    });

    it("reverts when net reward is below minimum", async function () {
      const { registry, subscriber, targetContract } = await loadFixture(deployFixture);
      const expiry = (await time.latest()) + ONE_DAY;
      // value=9900: fee=99, netReward=9801 < MIN_REWARD(10000)
      await expect(
        registry
          .connect(subscriber)
          .createSubscription(
            targetContract,
            TRANSFER_SIG_HASH,
            CONDITION_HASH,
            expiry,
            ethers.ZeroAddress,
            { value: 9_900n }
          )
      ).to.be.revertedWithCustomError(registry, "InsufficientReward");
    });

    it("accepts value giving net reward at minimum", async function () {
      const { registry, subscriber, targetContract } = await loadFixture(deployFixture);
      const expiry = (await time.latest()) + ONE_DAY;
      // value=11000: fee=110, netReward=10890 >= 10000
      await expect(
        registry
          .connect(subscriber)
          .createSubscription(
            targetContract,
            TRANSFER_SIG_HASH,
            CONDITION_HASH,
            expiry,
            ethers.ZeroAddress,
            { value: 11_000n }
          )
      ).not.to.be.reverted;
    });

    it("subscription status is Active after creation", async function () {
      const { registry, subscriber, targetContract } = await loadFixture(deployFixture);
      const id = await createSub(registry, subscriber, targetContract);
      const sub = await registry.getSubscription(id);
      expect(sub.status).to.equal(0);
    });
  });

  describe("triggerSubscription", function () {
    it("transitions status to Triggered and emits SubscriptionTriggered", async function () {
      const { registry, subscriber, executor, targetContract } = await loadFixture(deployFixture);
      const value = ethers.parseEther("0.01");
      const id = await createSub(registry, subscriber, targetContract, value);
      const stakeRequired = await registry.getExecutorStakeRequired(id);

      const tx = await registry
        .connect(executor)
        .triggerSubscription(id, TRIGGER_PROOF, { value: stakeRequired });

      const receipt = await tx.wait();
      const block = await ethers.provider.getBlock(receipt!.blockNumber);
      const expectedSettleableAt = block!.timestamp + ONE_HOUR;

      await expect(tx)
        .to.emit(registry, "SubscriptionTriggered")
        .withArgs(id, executor.address, TRIGGER_PROOF, stakeRequired, expectedSettleableAt);
    });

    it("records executor, executorStake, and settleableAt on the struct", async function () {
      const { registry, subscriber, executor, targetContract } = await loadFixture(deployFixture);
      const value = ethers.parseEther("0.01");
      const id = await createSub(registry, subscriber, targetContract, value);
      const stakeRequired = await registry.getExecutorStakeRequired(id);

      const tx = await registry
        .connect(executor)
        .triggerSubscription(id, TRIGGER_PROOF, { value: stakeRequired });
      const receipt = await tx.wait();
      const block = await ethers.provider.getBlock(receipt!.blockNumber);

      const sub = await registry.getSubscription(id);
      expect(sub.executor).to.equal(executor.address);
      expect(sub.executorStake).to.equal(stakeRequired);
      expect(sub.settleableAt).to.equal(block!.timestamp + ONE_HOUR);
      expect(sub.status).to.equal(1);
    });

    it("stake equals 5% of net reward, floored at MIN_STAKE", async function () {
      const { registry, subscriber, targetContract } = await loadFixture(deployFixture);
      const value = ethers.parseEther("0.01");
      const id = await createSub(registry, subscriber, targetContract, value);
      const netReward = calcNetReward(value);
      expect(await registry.getExecutorStakeRequired(id)).to.equal(calcStake(netReward));
    });

    it("reverts when stake is insufficient", async function () {
      const { registry, subscriber, executor, targetContract } = await loadFixture(deployFixture);
      const id = await createSub(registry, subscriber, targetContract);
      const stakeRequired = await registry.getExecutorStakeRequired(id);

      await expect(
        registry
          .connect(executor)
          .triggerSubscription(id, TRIGGER_PROOF, { value: stakeRequired - 1n })
      ).to.be.revertedWithCustomError(registry, "InsufficientStake");
    });

    it("refunds stake overpayment to claimableBalance", async function () {
      const { registry, subscriber, executor, targetContract } = await loadFixture(deployFixture);
      const id = await createSub(registry, subscriber, targetContract);
      const stakeRequired = await registry.getExecutorStakeRequired(id);

      await registry
        .connect(executor)
        .triggerSubscription(id, TRIGGER_PROOF, { value: stakeRequired + 5_000n });

      expect(await registry.claimableBalance(executor.address)).to.equal(5_000n);
    });

    it("reverts if subscription is not Active", async function () {
      const { registry, subscriber, executor, targetContract } = await loadFixture(deployFixture);
      const id = await createSub(registry, subscriber, targetContract);
      await triggerSub(registry, executor, id);

      const stakeRequired = await registry.getExecutorStakeRequired(id);
      await expect(
        registry
          .connect(executor)
          .triggerSubscription(id, TRIGGER_PROOF, { value: stakeRequired })
      ).to.be.revertedWithCustomError(registry, "WrongStatus");
    });

    it("reverts if subscription has expired", async function () {
      const { registry, subscriber, executor, targetContract } = await loadFixture(deployFixture);
      const id = await createSub(registry, subscriber, targetContract);
      await time.increase(ONE_DAY + 1);

      const stakeRequired = await registry.getExecutorStakeRequired(id);
      await expect(
        registry
          .connect(executor)
          .triggerSubscription(id, TRIGGER_PROOF, { value: stakeRequired })
      ).to.be.revertedWithCustomError(registry, "AlreadyExpired");
    });

    it("reverts for non-existent subscription ID", async function () {
      const { registry, executor } = await loadFixture(deployFixture);
      await expect(
        registry
          .connect(executor)
          .triggerSubscription(999n, TRIGGER_PROOF, { value: 1_000n })
      ).to.be.revertedWithCustomError(registry, "SubscriptionNotFound");
    });

    it("enforces allowedExecutor whitelist", async function () {
      const { registry, subscriber, executor, other, targetContract } =
        await loadFixture(deployFixture);
      const id = await createSub(
        registry, subscriber, targetContract,
        ethers.parseEther("0.01"), executor.address
      );
      const stakeRequired = await registry.getExecutorStakeRequired(id);

      await expect(
        registry
          .connect(other)
          .triggerSubscription(id, TRIGGER_PROOF, { value: stakeRequired })
      ).to.be.revertedWithCustomError(registry, "UnauthorizedExecutor");

      await expect(
        registry
          .connect(executor)
          .triggerSubscription(id, TRIGGER_PROOF, { value: stakeRequired })
      ).not.to.be.reverted;
    });

    it("adds executor stake to totalLocked", async function () {
      const { registry, subscriber, executor, targetContract } = await loadFixture(deployFixture);
      const value = ethers.parseEther("0.01");
      const id = await createSub(registry, subscriber, targetContract, value);
      const netReward = calcNetReward(value);
      const stakeRequired = calcStake(netReward);

      await triggerSub(registry, executor, id);

      expect(await registry.totalLocked()).to.equal(netReward + stakeRequired);
    });
  });

  describe("settleSubscription", function () {
    it("credits executor claimableBalance and emits SubscriptionSettled", async function () {
      const { registry, subscriber, executor, targetContract } = await loadFixture(deployFixture);
      const value = ethers.parseEther("0.01");
      const id = await createSub(registry, subscriber, targetContract, value);
      const stakeRequired = await registry.getExecutorStakeRequired(id);

      await triggerSub(registry, executor, id);
      await time.increase(ONE_HOUR + 1);

      const netReward = calcNetReward(value);
      await expect(registry.connect(executor).settleSubscription(id))
        .to.emit(registry, "SubscriptionSettled")
        .withArgs(id, executor.address, netReward, stakeRequired);

      expect(await registry.claimableBalance(executor.address)).to.equal(
        netReward + stakeRequired
      );
    });

    it("executor receives reward + stake after calling withdraw()", async function () {
      const { registry, subscriber, executor, targetContract } = await loadFixture(deployFixture);
      const value = ethers.parseEther("0.01");
      const id = await createSub(registry, subscriber, targetContract, value);
      const stakeRequired = await registry.getExecutorStakeRequired(id);

      await triggerSub(registry, executor, id);
      await time.increase(ONE_HOUR + 1);
      await registry.connect(executor).settleSubscription(id);

      const expectedPayout = calcNetReward(value) + stakeRequired;
      const balBefore = await ethers.provider.getBalance(executor.address);
      await registry.connect(executor).withdraw();
      const balAfter = await ethers.provider.getBalance(executor.address);

      expect(balAfter - balBefore).to.be.closeTo(expectedPayout, ethers.parseEther("0.001"));
    });

    it("sets status to Settled", async function () {
      const { registry, subscriber, executor, targetContract } = await loadFixture(deployFixture);
      const id = await createSub(registry, subscriber, targetContract);
      await triggerSub(registry, executor, id);
      await time.increase(ONE_HOUR + 1);
      await registry.connect(executor).settleSubscription(id);

      const sub = await registry.getSubscription(id);
      expect(sub.status).to.equal(2);
    });

    it("clears totalLocked after settle", async function () {
      const { registry, subscriber, executor, targetContract } = await loadFixture(deployFixture);
      const id = await createSub(registry, subscriber, targetContract);
      await triggerSub(registry, executor, id);
      await time.increase(ONE_HOUR + 1);
      await registry.connect(executor).settleSubscription(id);
      expect(await registry.totalLocked()).to.equal(0n);
    });

    it("settleableAt snapshot is immune to updateChallengePeriod()", async function () {
      const { registry, owner, subscriber, executor, targetContract } =
        await loadFixture(deployFixture);
      const id = await createSub(registry, subscriber, targetContract);
      await triggerSub(registry, executor, id);

      await registry.connect(owner).updateChallengePeriod(MAX_CHALLENGE);

      await time.increase(ONE_HOUR + 1);
      await expect(registry.connect(executor).settleSubscription(id)).not.to.be.reverted;
    });

    it("reverts if challenge period has not elapsed", async function () {
      const { registry, subscriber, executor, targetContract } = await loadFixture(deployFixture);
      const id = await createSub(registry, subscriber, targetContract);
      await triggerSub(registry, executor, id);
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

    it("can be called by anyone — reward still goes to the executor", async function () {
      const { registry, subscriber, executor, other, targetContract } =
        await loadFixture(deployFixture);
      const value = ethers.parseEther("0.01");
      const id = await createSub(registry, subscriber, targetContract, value);
      const stakeRequired = await registry.getExecutorStakeRequired(id);

      await triggerSub(registry, executor, id);
      await time.increase(ONE_HOUR + 1);
      await registry.connect(other).settleSubscription(id);

      const netReward = calcNetReward(value);
      expect(await registry.claimableBalance(executor.address)).to.equal(
        netReward + stakeRequired
      );
      expect(await registry.claimableBalance(other.address)).to.equal(0n);
    });
  });

  describe("disputeTrigger", function () {
    it("credits subscriber reward + slashed stake to claimableBalance", async function () {
      const { registry, subscriber, executor, targetContract } = await loadFixture(deployFixture);
      const value = ethers.parseEther("0.01");
      const id = await createSub(registry, subscriber, targetContract, value);
      const stakeRequired = await registry.getExecutorStakeRequired(id);
      await triggerSub(registry, executor, id);

      const netReward = calcNetReward(value);
      await expect(registry.connect(subscriber).disputeTrigger(id))
        .to.emit(registry, "SubscriptionDisputed")
        .withArgs(id, subscriber.address, stakeRequired)
        .and.to.emit(registry, "SubscriptionCancelled")
        .withArgs(id, subscriber.address);

      expect(await registry.claimableBalance(subscriber.address)).to.equal(
        netReward + stakeRequired
      );
    });

    it("subscriber receives reward + stake after calling withdraw()", async function () {
      const { registry, subscriber, executor, targetContract } = await loadFixture(deployFixture);
      const value = ethers.parseEther("0.01");
      const id = await createSub(registry, subscriber, targetContract, value);
      const stakeRequired = await registry.getExecutorStakeRequired(id);
      await triggerSub(registry, executor, id);
      await registry.connect(subscriber).disputeTrigger(id);

      const expectedPayout = calcNetReward(value) + stakeRequired;
      const balBefore = await ethers.provider.getBalance(subscriber.address);
      await registry.connect(subscriber).withdraw();
      const balAfter = await ethers.provider.getBalance(subscriber.address);
      expect(balAfter - balBefore).to.be.closeTo(expectedPayout, ethers.parseEther("0.001"));
    });

    it("sets status to Cancelled", async function () {
      const { registry, subscriber, executor, targetContract } = await loadFixture(deployFixture);
      const id = await createSub(registry, subscriber, targetContract);
      await triggerSub(registry, executor, id);
      await registry.connect(subscriber).disputeTrigger(id);

      const sub = await registry.getSubscription(id);
      expect(sub.status).to.equal(4);
    });

    it("reverts if caller is not the subscriber", async function () {
      const { registry, subscriber, executor, other, targetContract } =
        await loadFixture(deployFixture);
      const id = await createSub(registry, subscriber, targetContract);
      await triggerSub(registry, executor, id);

      await expect(
        registry.connect(other).disputeTrigger(id)
      ).to.be.revertedWithCustomError(registry, "NotSubscriber");
    });

    it("reverts if challenge period has already elapsed", async function () {
      const { registry, subscriber, executor, targetContract } = await loadFixture(deployFixture);
      const id = await createSub(registry, subscriber, targetContract);
      await triggerSub(registry, executor, id);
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

  describe("cancelSubscription", function () {
    it("credits subscriber and emits SubscriptionCancelled", async function () {
      const { registry, subscriber, targetContract } = await loadFixture(deployFixture);
      const value = ethers.parseEther("0.01");
      const id = await createSub(registry, subscriber, targetContract, value);

      await expect(registry.connect(subscriber).cancelSubscription(id))
        .to.emit(registry, "SubscriptionCancelled")
        .withArgs(id, subscriber.address);

      expect(await registry.claimableBalance(subscriber.address)).to.equal(calcNetReward(value));
    });

    it("subscriber receives refund after calling withdraw()", async function () {
      const { registry, subscriber, targetContract } = await loadFixture(deployFixture);
      const value = ethers.parseEther("0.01");
      const id = await createSub(registry, subscriber, targetContract, value);
      const netReward = calcNetReward(value);

      await registry.connect(subscriber).cancelSubscription(id);

      const balBefore = await ethers.provider.getBalance(subscriber.address);
      await registry.connect(subscriber).withdraw();
      const balAfter = await ethers.provider.getBalance(subscriber.address);
      expect(balAfter - balBefore).to.be.closeTo(netReward, ethers.parseEther("0.001"));
    });

    it("sets status to Cancelled", async function () {
      const { registry, subscriber, targetContract } = await loadFixture(deployFixture);
      const id = await createSub(registry, subscriber, targetContract);
      await registry.connect(subscriber).cancelSubscription(id);

      const sub = await registry.getSubscription(id);
      expect(sub.status).to.equal(4);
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
      await triggerSub(registry, executor, id);

      await expect(
        registry.connect(subscriber).cancelSubscription(id)
      ).to.be.revertedWithCustomError(registry, "WrongStatus");
    });
  });

  describe("expireSubscription", function () {
    it("credits subscriber and emits SubscriptionExpired", async function () {
      const { registry, subscriber, other, targetContract } = await loadFixture(deployFixture);
      const value = ethers.parseEther("0.01");
      const id = await createSub(registry, subscriber, targetContract, value);

      await time.increase(ONE_DAY + 1);

      await expect(registry.connect(other).expireSubscription(id))
        .to.emit(registry, "SubscriptionExpired")
        .withArgs(id);

      expect(await registry.claimableBalance(subscriber.address)).to.equal(calcNetReward(value));
    });

    it("subscriber receives refund after calling withdraw()", async function () {
      const { registry, subscriber, other, targetContract } = await loadFixture(deployFixture);
      const value = ethers.parseEther("0.01");
      const id = await createSub(registry, subscriber, targetContract, value);
      const netReward = calcNetReward(value);

      await time.increase(ONE_DAY + 1);
      await registry.connect(other).expireSubscription(id);

      const balBefore = await ethers.provider.getBalance(subscriber.address);
      await registry.connect(subscriber).withdraw();
      const balAfter = await ethers.provider.getBalance(subscriber.address);
      expect(balAfter - balBefore).to.be.closeTo(netReward, ethers.parseEther("0.001"));
    });

    it("sets status to Expired", async function () {
      const { registry, subscriber, other, targetContract } = await loadFixture(deployFixture);
      const id = await createSub(registry, subscriber, targetContract);
      await time.increase(ONE_DAY + 1);
      await registry.connect(other).expireSubscription(id);

      const sub = await registry.getSubscription(id);
      expect(sub.status).to.equal(5);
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

  describe("withdraw", function () {
    it("reverts when claimableBalance is zero", async function () {
      const { registry, executor } = await loadFixture(deployFixture);
      await expect(
        registry.connect(executor).withdraw()
      ).to.be.revertedWithCustomError(registry, "NothingToWithdraw");
    });

    it("emits BalanceWithdrawn with correct amount", async function () {
      const { registry, subscriber, targetContract } = await loadFixture(deployFixture);
      const value = ethers.parseEther("0.01");
      const id = await createSub(registry, subscriber, targetContract, value);
      await registry.connect(subscriber).cancelSubscription(id);

      await expect(registry.connect(subscriber).withdraw())
        .to.emit(registry, "BalanceWithdrawn")
        .withArgs(subscriber.address, calcNetReward(value));
    });

    it("zeroes claimableBalance after withdrawal", async function () {
      const { registry, subscriber, targetContract } = await loadFixture(deployFixture);
      const id = await createSub(registry, subscriber, targetContract);
      await registry.connect(subscriber).cancelSubscription(id);
      await registry.connect(subscriber).withdraw();
      expect(await registry.claimableBalance(subscriber.address)).to.equal(0n);
    });

    it("second withdraw reverts", async function () {
      const { registry, subscriber, targetContract } = await loadFixture(deployFixture);
      const id = await createSub(registry, subscriber, targetContract);
      await registry.connect(subscriber).cancelSubscription(id);
      await registry.connect(subscriber).withdraw();
      await expect(
        registry.connect(subscriber).withdraw()
      ).to.be.revertedWithCustomError(registry, "NothingToWithdraw");
    });

    it("decrements totalClaimable after withdrawal", async function () {
      const { registry, subscriber, targetContract } = await loadFixture(deployFixture);
      const value = ethers.parseEther("0.01");
      const id = await createSub(registry, subscriber, targetContract, value);
      await registry.connect(subscriber).cancelSubscription(id);

      const before = await registry.totalClaimable();
      await registry.connect(subscriber).withdraw();
      expect(await registry.totalClaimable()).to.equal(before - calcNetReward(value));
    });
  });

  describe("withdrawFees", function () {
    it("owner receives accumulated protocol fees", async function () {
      const { registry, owner, subscriber, targetContract } = await loadFixture(deployFixture);
      const value = ethers.parseEther("0.01");
      await createSub(registry, subscriber, targetContract, value);
      await createSub(registry, subscriber, targetContract, value);

      const expectedFees = calcFee(value) * 2n;
      const balBefore = await ethers.provider.getBalance(owner.address);

      await expect(registry.connect(owner).withdrawFees())
        .to.emit(registry, "FeesWithdrawn")
        .withArgs(owner.address, expectedFees);

      const balAfter = await ethers.provider.getBalance(owner.address);
      expect(balAfter - balBefore).to.be.closeTo(expectedFees, ethers.parseEther("0.001"));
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

  describe("rescueETH", function () {
    it("rescues force-sent ETH beyond accounting", async function () {
      const { registry, owner, other } = await loadFixture(deployFixture);
      const excess = ethers.parseEther("0.05");
      await other.sendTransaction({ to: await registry.getAddress(), value: excess });

      const balBefore = await ethers.provider.getBalance(owner.address);
      await expect(registry.connect(owner).rescueETH())
        .to.emit(registry, "ETHRescued")
        .withArgs(owner.address, excess);

      const balAfter = await ethers.provider.getBalance(owner.address);
      expect(balAfter - balBefore).to.be.closeTo(excess, ethers.parseEther("0.001"));
    });

    it("reverts if there is nothing to rescue", async function () {
      const { registry, owner } = await loadFixture(deployFixture);
      await expect(
        registry.connect(owner).rescueETH()
      ).to.be.revertedWithCustomError(registry, "NothingToRescue");
    });

    it("reverts if caller is not the owner", async function () {
      const { registry, other } = await loadFixture(deployFixture);
      await other.sendTransaction({
        to: await registry.getAddress(),
        value: ethers.parseEther("0.05"),
      });
      await expect(
        registry.connect(other).rescueETH()
      ).to.be.revertedWithCustomError(registry, "OwnableUnauthorizedAccount");
    });
  });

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

    it("reverts if new period is below MIN_CHALLENGE", async function () {
      const { registry, owner } = await loadFixture(deployFixture);
      await expect(
        registry.connect(owner).updateChallengePeriod(MIN_CHALLENGE - 1)
      ).to.be.revertedWithCustomError(registry, "InvalidChallengePeriod");
    });

    it("reverts if new period is above MAX_CHALLENGE", async function () {
      const { registry, owner } = await loadFixture(deployFixture);
      await expect(
        registry.connect(owner).updateChallengePeriod(MAX_CHALLENGE + 1)
      ).to.be.revertedWithCustomError(registry, "InvalidChallengePeriod");
    });

    it("accepts MIN_CHALLENGE and MAX_CHALLENGE exactly", async function () {
      const { registry, owner } = await loadFixture(deployFixture);
      await expect(registry.connect(owner).updateChallengePeriod(MIN_CHALLENGE)).not.to.be.reverted;
      await expect(registry.connect(owner).updateChallengePeriod(MAX_CHALLENGE)).not.to.be.reverted;
    });

    it("does not change settleableAt of already-triggered subscriptions", async function () {
      const { registry, owner, subscriber, executor, targetContract } =
        await loadFixture(deployFixture);
      const id = await createSub(registry, subscriber, targetContract);
      await triggerSub(registry, executor, id);

      const snapshotBefore = (await registry.getSubscription(id)).settleableAt;
      await registry.connect(owner).updateChallengePeriod(MIN_CHALLENGE);
      expect((await registry.getSubscription(id)).settleableAt).to.equal(snapshotBefore);
    });
  });

  describe("Reentrancy Protection", function () {
    it("malicious executor cannot double-withdraw via re-entry", async function () {
      const { registry, subscriber, targetContract } = await loadFixture(deployFixture);

      const MaliciousFactory = await ethers.getContractFactory("MaliciousReceiver");
      const malicious = await MaliciousFactory.deploy(await registry.getAddress());
      await malicious.waitForDeployment();
      const maliciousAddr = await malicious.getAddress();

      const value = ethers.parseEther("0.01");
      const id = await createSub(registry, subscriber, targetContract, value);
      const stakeRequired = await registry.getExecutorStakeRequired(id);

      await malicious.trigger(id, TRIGGER_PROOF, { value: stakeRequired });
      await time.increase(ONE_HOUR + 1);

      await malicious.settle(id);

      expect(await registry.claimableBalance(maliciousAddr)).to.equal(0n);
      const registryBalance = await ethers.provider.getBalance(await registry.getAddress());
      expect(registryBalance).to.be.closeTo(await registry.accumulatedFees(), 100n);

      await expect(malicious.settle(id)).to.be.reverted;
    });

    it("malicious subscriber cannot double-withdraw via re-entry", async function () {
      const { registry, targetContract } = await loadFixture(deployFixture);

      const MaliciousFactory = await ethers.getContractFactory("MaliciousReceiver");
      const malicious = await MaliciousFactory.deploy(await registry.getAddress());
      await malicious.waitForDeployment();
      const maliciousAddr = await malicious.getAddress();

      const value = ethers.parseEther("0.01");
      const expiry = (await time.latest()) + ONE_DAY;

      await malicious.subscribe(
        targetContract,
        TRANSFER_SIG_HASH,
        CONDITION_HASH,
        expiry,
        ethers.ZeroAddress,
        { value }
      );

      await malicious.cancel(1n);

      expect(await registry.claimableBalance(maliciousAddr)).to.equal(0n);
      const registryBalance = await ethers.provider.getBalance(await registry.getAddress());
      expect(registryBalance).to.be.closeTo(await registry.accumulatedFees(), 100n);

      await expect(malicious.cancel(1n)).to.be.reverted;
    });
  });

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

    it("getExecutorStakeRequired reverts for non-existent subscription", async function () {
      const { registry } = await loadFixture(deployFixture);
      await expect(
        registry.getExecutorStakeRequired(999n)
      ).to.be.revertedWithCustomError(registry, "SubscriptionNotFound");
    });

    it("claimableBalance returns 0 for accounts with no credits", async function () {
      const { registry, executor } = await loadFixture(deployFixture);
      expect(await registry.claimableBalance(executor.address)).to.equal(0n);
    });
  });
});
