// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import "@openzeppelin/contracts/access/Ownable.sol";
import "./interfaces/IEventSubscriptionRegistry.sol";

/// @title EventSubscriptionRegistry
/// @notice On-chain event subscription state machine for Rootstock (RSK).
///
/// @dev SECURITY MODEL
///      - ReentrancyGuard on all functions that transfer ETH
///      - Checks-Effects-Interactions (CEI): state is fully updated before any
///        `.call{value: ...}()` is made
///      - Pull-based settlement: executor initiates settleSubscription; no ETH
///        moves during triggerSubscription, eliminating push-reentrancy risk
///      - Custom errors (gas-efficient; no string-based reverts)
///      - Protocol fee (1%) deducted at creation and stored separately; the
///        Subscription.reward field always reflects what the executor will receive
///
/// @dev RSK COMPATIBILITY
///      Compiled with evmVersion: "london" (see hardhat.config.ts) to avoid
///      the PUSH0 opcode which is not supported by RSK's VM.
///
/// @dev OPTIMISTIC TRIGGER MODEL
///      triggerSubscription accepts opaque bytes as triggerProof (off-chain
///      evidence). The contract does not verify proofs on-chain. Economic
///      security comes from the challenge period: a subscriber who sees a
///      false trigger has `challengePeriod` seconds to call disputeTrigger and
///      reclaim their RBTC.
contract EventSubscriptionRegistry is
    IEventSubscriptionRegistry,
    ReentrancyGuard,
    Ownable
{
    // =========================================================
    // Constants
    // =========================================================

    uint256 public constant FEE_BPS = 100;          // 1% protocol fee
    uint256 public constant BPS_DENOMINATOR = 10_000;
    uint256 public constant MIN_REWARD = 1_000 wei; // dust protection

    // =========================================================
    // State
    // =========================================================

    uint256 public challengePeriod;
    uint256 public accumulatedFees;

    // IDs start at 1; 0 is treated as "not found" by callers
    uint256 private _nextId;

    mapping(uint256 => Subscription) private _subscriptions;
    mapping(address => uint256[]) private _subscriberSubscriptions;

    // =========================================================
    // Custom Errors
    // =========================================================

    error InvalidTargetContract();
    error InvalidExpiry();
    error InsufficientReward();
    error WrongStatus(uint256 id, Status current, Status required);
    error NotSubscriber(uint256 id);
    error ChallengePeriodNotElapsed(uint256 id, uint256 settleableAt);
    error ChallengePeriodElapsed(uint256 id);
    error NotExpired(uint256 id, uint256 expiry);
    error AlreadyExpired(uint256 id);
    error NoFeesToWithdraw();
    error TransferFailed();
    error InvalidChallengePeriod();

    // =========================================================
    // Constructor
    // =========================================================

    /// @param initialChallengePeriod Challenge period in seconds (e.g. 3600 = 1 hour)
    /// @param initialOwner Owner address for admin functions and fee withdrawal
    constructor(uint256 initialChallengePeriod, address initialOwner)
        Ownable(initialOwner)
    {
        if (initialChallengePeriod == 0) revert InvalidChallengePeriod();
        challengePeriod = initialChallengePeriod;
        _nextId = 1;
    }

    // =========================================================
    // External State-Changing Functions
    // =========================================================

    /// @inheritdoc IEventSubscriptionRegistry
    function createSubscription(
        address targetContract,
        bytes32 eventSignatureHash,
        bytes32 conditionHash,
        uint256 expiry
    ) external payable nonReentrant returns (uint256 id) {
        // --- Checks ---
        if (targetContract == address(0)) revert InvalidTargetContract();
        if (expiry <= block.timestamp) revert InvalidExpiry();
        if (msg.value < MIN_REWARD) revert InsufficientReward();

        // --- Calculate fee and net reward ---
        uint256 fee = (msg.value * FEE_BPS) / BPS_DENOMINATOR;
        uint256 netReward = msg.value - fee;

        // --- Effects ---
        id = _nextId++;
        accumulatedFees += fee;

        Subscription storage sub = _subscriptions[id];
        sub.id = id;
        sub.subscriber = msg.sender;
        sub.targetContract = targetContract;
        sub.eventSignatureHash = eventSignatureHash;
        sub.conditionHash = conditionHash;
        sub.reward = netReward;
        sub.expiry = expiry;
        sub.status = Status.Active;
        // sub.executor and sub.triggeredAt remain zero (default values)

        _subscriberSubscriptions[msg.sender].push(id);

        emit SubscriptionCreated(
            id,
            msg.sender,
            targetContract,
            eventSignatureHash,
            netReward,
            expiry
        );
    }

    /// @inheritdoc IEventSubscriptionRegistry
    function triggerSubscription(
        uint256 id,
        bytes calldata triggerProof
    ) external nonReentrant {
        Subscription storage sub = _subscriptions[id];

        // --- Checks ---
        _requireStatus(sub, Status.Active);
        // Prevent triggering after expiry — caller should use expireSubscription instead
        if (block.timestamp >= sub.expiry) revert AlreadyExpired(id);

        // --- Effects (CEI: all state changes before any external interaction) ---
        sub.status = Status.Triggered;
        sub.executor = msg.sender;
        sub.triggeredAt = block.timestamp;

        // triggerProof is stored only in the event log for off-chain verification
        emit SubscriptionTriggered(id, msg.sender, triggerProof, block.timestamp);
    }

    /// @inheritdoc IEventSubscriptionRegistry
    function settleSubscription(uint256 id) external nonReentrant {
        Subscription storage sub = _subscriptions[id];

        // --- Checks ---
        _requireStatus(sub, Status.Triggered);

        uint256 settleableAt = sub.triggeredAt + challengePeriod;
        if (block.timestamp < settleableAt) {
            revert ChallengePeriodNotElapsed(id, settleableAt);
        }

        // --- Effects ---
        address executor = sub.executor;
        uint256 reward = sub.reward;
        sub.status = Status.Settled;

        emit SubscriptionSettled(id, executor, reward);

        // --- Interaction (after all state changes) ---
        (bool success, ) = executor.call{value: reward}("");
        if (!success) revert TransferFailed();
    }

    /// @inheritdoc IEventSubscriptionRegistry
    function disputeTrigger(uint256 id) external nonReentrant {
        Subscription storage sub = _subscriptions[id];

        // --- Checks ---
        if (msg.sender != sub.subscriber) revert NotSubscriber(id);
        _requireStatus(sub, Status.Triggered);

        uint256 settleableAt = sub.triggeredAt + challengePeriod;
        if (block.timestamp >= settleableAt) {
            revert ChallengePeriodElapsed(id);
        }

        // --- Effects ---
        address subscriber = sub.subscriber;
        uint256 reward = sub.reward;
        sub.status = Status.Cancelled;

        emit SubscriptionDisputed(id, subscriber);
        emit SubscriptionCancelled(id, subscriber);

        // --- Interaction ---
        (bool success, ) = subscriber.call{value: reward}("");
        if (!success) revert TransferFailed();
    }

    /// @inheritdoc IEventSubscriptionRegistry
    function cancelSubscription(uint256 id) external nonReentrant {
        Subscription storage sub = _subscriptions[id];

        // --- Checks ---
        if (msg.sender != sub.subscriber) revert NotSubscriber(id);
        _requireStatus(sub, Status.Active);

        // --- Effects ---
        address subscriber = sub.subscriber;
        uint256 reward = sub.reward;
        sub.status = Status.Cancelled;

        emit SubscriptionCancelled(id, subscriber);

        // --- Interaction ---
        (bool success, ) = subscriber.call{value: reward}("");
        if (!success) revert TransferFailed();
    }

    /// @inheritdoc IEventSubscriptionRegistry
    function expireSubscription(uint256 id) external nonReentrant {
        Subscription storage sub = _subscriptions[id];

        // --- Checks ---
        _requireStatus(sub, Status.Active);
        if (block.timestamp < sub.expiry) revert NotExpired(id, sub.expiry);

        // --- Effects ---
        address subscriber = sub.subscriber;
        uint256 reward = sub.reward;
        sub.status = Status.Expired;

        emit SubscriptionExpired(id);

        // --- Interaction ---
        (bool success, ) = subscriber.call{value: reward}("");
        if (!success) revert TransferFailed();
    }

    // =========================================================
    // Admin Functions
    // =========================================================

    /// @inheritdoc IEventSubscriptionRegistry
    function withdrawFees() external onlyOwner nonReentrant {
        uint256 amount = accumulatedFees;
        if (amount == 0) revert NoFeesToWithdraw();

        // --- Effects ---
        accumulatedFees = 0;

        emit FeesWithdrawn(msg.sender, amount);

        // --- Interaction ---
        (bool success, ) = msg.sender.call{value: amount}("");
        if (!success) revert TransferFailed();
    }

    /// @inheritdoc IEventSubscriptionRegistry
    function updateChallengePeriod(uint256 newPeriod) external onlyOwner {
        if (newPeriod == 0) revert InvalidChallengePeriod();
        challengePeriod = newPeriod;
        emit ChallengePeriodUpdated(newPeriod);
    }

    // =========================================================
    // View Functions
    // =========================================================

    /// @inheritdoc IEventSubscriptionRegistry
    function getSubscription(uint256 id)
        external
        view
        returns (Subscription memory)
    {
        return _subscriptions[id];
    }

    /// @inheritdoc IEventSubscriptionRegistry
    function getSubscriberSubscriptions(address subscriber)
        external
        view
        returns (uint256[] memory)
    {
        return _subscriberSubscriptions[subscriber];
    }

    // =========================================================
    // Internal Helpers
    // =========================================================

    /// @dev Reverts with WrongStatus if the subscription is not in the expected state
    function _requireStatus(
        Subscription storage sub,
        Status required
    ) internal view {
        if (sub.status != required) {
            revert WrongStatus(sub.id, sub.status, required);
        }
    }
}
