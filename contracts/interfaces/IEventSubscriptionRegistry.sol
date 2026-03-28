// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

interface IEventSubscriptionRegistry {

    enum Status {
        Active,    // live, awaiting trigger
        Triggered, // executor staked; challenge window running
        Settled,   // executor reward credited; terminal
        Disputed,  // unused; reserved slot
        Cancelled, // subscriber cancelled or won dispute; terminal
        Expired    // passed expiry untriggered; terminal
    }

    struct Subscription {
        uint256 id;
        address subscriber;
        address targetContract;
        bytes32 eventSignatureHash;
        bytes32 conditionHash;
        uint256 reward;        // net (post-fee)
        uint256 executorStake; // returned on settle, slashed on dispute
        uint256 expiry;
        uint256 settleableAt;  // snapshot: block.timestamp + challengePeriod at trigger time
        Status  status;
        address executor;
        address allowedExecutor; // address(0) = open
    }

    event SubscriptionCreated(
        uint256 indexed id,
        address indexed subscriber,
        address indexed targetContract,
        bytes32 eventSignatureHash,
        uint256 reward,
        uint256 expiry,
        address allowedExecutor
    );

    event SubscriptionTriggered(
        uint256 indexed id,
        address indexed executor,
        bytes   triggerProof,
        uint256 stake,
        uint256 settleableAt
    );

    event SubscriptionSettled(
        uint256 indexed id,
        address indexed executor,
        uint256 reward,
        uint256 executorStake
    );

    event SubscriptionDisputed(
        uint256 indexed id,
        address indexed subscriber,
        uint256 slashedStake
    );

    event SubscriptionCancelled(uint256 indexed id, address indexed subscriber);
    event SubscriptionExpired(uint256 indexed id);
    event ChallengePeriodUpdated(uint256 newPeriod);
    event FeesWithdrawn(address indexed owner, uint256 amount);
    event BalanceWithdrawn(address indexed recipient, uint256 amount);
    event ETHRescued(address indexed owner, uint256 amount);

    error InvalidTargetContract();
    error TargetNotContract();
    error InvalidExpiry();
    error InsufficientReward();
    error InsufficientStake(uint256 required, uint256 provided);
    error WrongStatus(uint256 id, Status current, Status required);
    error SubscriptionNotFound(uint256 id);
    error NotSubscriber(uint256 id);
    error UnauthorizedExecutor(uint256 id);
    error ChallengePeriodNotElapsed(uint256 id, uint256 settleableAt);
    error ChallengePeriodElapsed(uint256 id);
    error NotExpired(uint256 id, uint256 expiry);
    error AlreadyExpired(uint256 id);
    error NoFeesToWithdraw();
    error NothingToWithdraw();
    error NothingToRescue();
    error TransferFailed();
    error InvalidChallengePeriod();

    /// @param allowedExecutor Only this address may trigger (address(0) = open)
    /// @return id The assigned subscription ID
    function createSubscription(
        address targetContract,
        bytes32 eventSignatureHash,
        bytes32 conditionHash,
        uint256 expiry,
        address allowedExecutor
    ) external payable returns (uint256 id);

    /// @notice msg.value must be >= getExecutorStakeRequired(id)
    function triggerSubscription(uint256 id, bytes calldata triggerProof) external payable;

    function settleSubscription(uint256 id) external;
    function disputeTrigger(uint256 id) external;
    function cancelSubscription(uint256 id) external;
    function expireSubscription(uint256 id) external;

    /// @notice Pull claimable RBTC (rewards, refunds, slashed stakes)
    function withdraw() external;

    function withdrawFees() external;
    function updateChallengePeriod(uint256 newPeriod) external;
    function rescueETH() external;

    function getSubscription(uint256 id) external view returns (Subscription memory);
    function getSubscriberSubscriptions(address subscriber) external view returns (uint256[] memory);

    /// @notice Returns the stake executor must attach to triggerSubscription
    function getExecutorStakeRequired(uint256 id) external view returns (uint256);

    function challengePeriod() external view returns (uint256);
    function accumulatedFees() external view returns (uint256);
    function totalLocked() external view returns (uint256);
    function totalClaimable() external view returns (uint256);
    function claimableBalance(address account) external view returns (uint256);
}
