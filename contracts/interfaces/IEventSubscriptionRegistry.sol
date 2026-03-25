// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @title IEventSubscriptionRegistry
/// @notice Interface for the rsk-notify on-chain event subscription state machine.
/// @dev Subscribers lock RBTC as a reward incentive. Executors report matching
///      on-chain events and earn the reward after a challenge period. Subscribers
///      can dispute a trigger within the challenge period to get a full refund.
interface IEventSubscriptionRegistry {
    // =========================================================
    // Types
    // =========================================================

    /// @notice Lifecycle states of a subscription
    enum Status {
        Active,    // Subscription is live, waiting for a trigger
        Triggered, // An executor has reported the event; challenge period is active
        Settled,   // Executor reward has been paid; terminal state
        Disputed,  // Reserved for future arbitration module (currently unused as terminal)
        Cancelled, // Subscriber cancelled or disputed; subscriber was refunded; terminal
        Expired    // Subscription passed its expiry; subscriber was refunded; terminal
    }

    /// @notice Full subscription record
    struct Subscription {
        uint256 id;
        address subscriber;
        address targetContract;
        /// @dev keccak256 of the event signature string, e.g.
        ///      keccak256("Transfer(address,address,uint256)")
        bytes32 eventSignatureHash;
        /// @dev keccak256 of ABI-encoded conditions for off-chain filtering
        bytes32 conditionHash;
        /// @dev Net reward in wei (after protocol fee deducted at creation)
        uint256 reward;
        uint256 expiry;
        Status status;
        address executor;
        uint256 triggeredAt;
    }

    // =========================================================
    // Events
    // =========================================================

    event SubscriptionCreated(
        uint256 indexed id,
        address indexed subscriber,
        address indexed targetContract,
        bytes32 eventSignatureHash,
        uint256 reward,
        uint256 expiry
    );

    event SubscriptionTriggered(
        uint256 indexed id,
        address indexed executor,
        bytes triggerProof,
        uint256 timestamp
    );

    event SubscriptionSettled(
        uint256 indexed id,
        address indexed executor,
        uint256 reward
    );

    /// @notice Emitted when a subscriber disputes a trigger within the challenge period
    event SubscriptionDisputed(uint256 indexed id, address indexed subscriber);

    event SubscriptionCancelled(uint256 indexed id, address indexed subscriber);

    event SubscriptionExpired(uint256 indexed id);

    event ChallengePeriodUpdated(uint256 newPeriod);

    event FeesWithdrawn(address indexed owner, uint256 amount);

    // =========================================================
    // State-Changing Functions
    // =========================================================

    /// @notice Create a new subscription and lock RBTC as executor reward
    /// @param targetContract The contract whose events to monitor
    /// @param eventSignatureHash keccak256 of the event signature string
    /// @param conditionHash keccak256 of ABI-encoded off-chain filter conditions
    /// @param expiry Unix timestamp after which the subscription auto-expires
    /// @return id The assigned on-chain subscription ID
    function createSubscription(
        address targetContract,
        bytes32 eventSignatureHash,
        bytes32 conditionHash,
        uint256 expiry
    ) external payable returns (uint256 id);

    /// @notice Executor reports that the subscribed event has occurred
    /// @param id Subscription ID
    /// @param triggerProof Opaque bytes (ABI-encoded txHash + blockNumber) stored
    ///        in the event for off-chain verification during the challenge period
    function triggerSubscription(uint256 id, bytes calldata triggerProof) external;

    /// @notice Executor collects the reward after the challenge period has elapsed
    /// @param id Subscription ID (must be in Triggered status)
    function settleSubscription(uint256 id) external;

    /// @notice Subscriber disputes a trigger within the challenge period
    /// @dev Cancels the subscription and refunds the subscriber's reward
    /// @param id Subscription ID (must be in Triggered status, within challenge period)
    function disputeTrigger(uint256 id) external;

    /// @notice Subscriber voluntarily cancels an active subscription and gets a refund
    /// @param id Subscription ID (must be in Active status)
    function cancelSubscription(uint256 id) external;

    /// @notice Anyone can expire a subscription that has passed its expiry timestamp
    /// @dev Refunds the reward to the subscriber
    /// @param id Subscription ID (must be in Active status, past expiry)
    function expireSubscription(uint256 id) external;

    // =========================================================
    // Admin Functions
    // =========================================================

    /// @notice Owner withdraws accumulated protocol fees
    function withdrawFees() external;

    /// @notice Owner updates the challenge period
    /// @param newPeriod New challenge period in seconds (must be > 0)
    function updateChallengePeriod(uint256 newPeriod) external;

    // =========================================================
    // View Functions
    // =========================================================

    function getSubscription(uint256 id) external view returns (Subscription memory);

    function getSubscriberSubscriptions(address subscriber) external view returns (uint256[] memory);

    function challengePeriod() external view returns (uint256);

    function accumulatedFees() external view returns (uint256);
}
