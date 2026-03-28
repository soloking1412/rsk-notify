// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

// NOTE: compile with evmVersion: "london" — RSK does not support PUSH0 (EIP-3855 / Shanghai)

import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import "@openzeppelin/contracts/access/Ownable.sol";
import "./interfaces/IEventSubscriptionRegistry.sol";

contract EventSubscriptionRegistry is
    IEventSubscriptionRegistry,
    ReentrancyGuard,
    Ownable
{
    uint256 public constant FEE_BPS            = 100;
    uint256 public constant EXECUTOR_STAKE_BPS = 500;
    uint256 public constant BPS_DENOMINATOR    = 10_000;
    uint256 public constant MIN_REWARD         = 10_000 wei;
    uint256 public constant MIN_STAKE          = 100 wei;
    uint256 public constant MIN_CHALLENGE      = 5 minutes;
    uint256 public constant MAX_CHALLENGE      = 30 days;

    uint256 public challengePeriod;
    uint256 public accumulatedFees;
    uint256 public totalLocked;
    uint256 public totalClaimable;

    uint256 private _nextId;

    mapping(uint256 => Subscription) private _subscriptions;
    mapping(address => uint256[])    private _subscriberSubscriptions;
    mapping(address => uint256) public claimableBalance;

    constructor(uint256 initialChallengePeriod, address initialOwner)
        Ownable(initialOwner)
    {
        _validateChallengePeriod(initialChallengePeriod);
        challengePeriod = initialChallengePeriod;
        _nextId = 1;
    }

    receive() external payable {}

    function createSubscription(
        address targetContract,
        bytes32 eventSignatureHash,
        bytes32 conditionHash,
        uint256 expiry,
        address allowedExecutor
    ) external payable nonReentrant returns (uint256 id) {
        if (targetContract == address(0)) revert InvalidTargetContract();
        if (targetContract.code.length == 0) revert TargetNotContract();
        if (expiry <= block.timestamp) revert InvalidExpiry();

        uint256 fee = (msg.value * FEE_BPS) / BPS_DENOMINATOR;
        if (fee == 0 && msg.value > 0) fee = 1;

        uint256 netReward = msg.value - fee;
        if (netReward < MIN_REWARD) revert InsufficientReward();

        id = _nextId++;
        accumulatedFees += fee;
        totalLocked     += netReward;

        Subscription storage sub = _subscriptions[id];
        sub.id                 = id;
        sub.subscriber         = msg.sender;
        sub.targetContract     = targetContract;
        sub.eventSignatureHash = eventSignatureHash;
        sub.conditionHash      = conditionHash;
        sub.reward             = netReward;
        sub.expiry             = expiry;
        sub.status             = Status.Active;
        sub.allowedExecutor    = allowedExecutor;

        _subscriberSubscriptions[msg.sender].push(id);

        emit SubscriptionCreated(
            id,
            msg.sender,
            targetContract,
            eventSignatureHash,
            netReward,
            expiry,
            allowedExecutor
        );
    }

    function triggerSubscription(
        uint256 id,
        bytes calldata triggerProof
    ) external payable nonReentrant {
        Subscription storage sub = _subscriptions[id];

        _requireExists(sub, id);
        _requireStatus(sub, Status.Active);
        if (block.timestamp >= sub.expiry) revert AlreadyExpired(id);

        if (sub.allowedExecutor != address(0) && msg.sender != sub.allowedExecutor) {
            revert UnauthorizedExecutor(id);
        }

        uint256 requiredStake = _calcStake(sub.reward);
        if (msg.value < requiredStake) revert InsufficientStake(requiredStake, msg.value);

        if (msg.value > requiredStake) {
            uint256 excess = msg.value - requiredStake;
            claimableBalance[msg.sender] += excess;
            totalClaimable               += excess;
        }

        uint256 snapshot = block.timestamp + challengePeriod;

        sub.status        = Status.Triggered;
        sub.executor      = msg.sender;
        sub.executorStake = requiredStake;
        sub.settleableAt  = snapshot;
        totalLocked      += requiredStake;

        emit SubscriptionTriggered(id, msg.sender, triggerProof, requiredStake, snapshot);
    }

    function settleSubscription(uint256 id) external nonReentrant {
        Subscription storage sub = _subscriptions[id];

        _requireExists(sub, id);
        _requireStatus(sub, Status.Triggered);
        if (block.timestamp < sub.settleableAt) {
            revert ChallengePeriodNotElapsed(id, sub.settleableAt);
        }

        address executor = sub.executor;
        uint256 payout   = sub.reward + sub.executorStake;

        sub.status   = Status.Settled;
        totalLocked -= payout;

        claimableBalance[executor] += payout;
        totalClaimable             += payout;

        emit SubscriptionSettled(id, executor, sub.reward, sub.executorStake);
    }

    function disputeTrigger(uint256 id) external nonReentrant {
        Subscription storage sub = _subscriptions[id];

        _requireExists(sub, id);
        if (msg.sender != sub.subscriber) revert NotSubscriber(id);
        _requireStatus(sub, Status.Triggered);
        if (block.timestamp >= sub.settleableAt) revert ChallengePeriodElapsed(id);

        address subscriber   = sub.subscriber;
        uint256 slashedStake = sub.executorStake;
        uint256 payout       = sub.reward + slashedStake;

        sub.status   = Status.Cancelled;
        totalLocked -= payout;

        claimableBalance[subscriber] += payout;
        totalClaimable               += payout;

        emit SubscriptionDisputed(id, subscriber, slashedStake);
        emit SubscriptionCancelled(id, subscriber);
    }

    function cancelSubscription(uint256 id) external nonReentrant {
        Subscription storage sub = _subscriptions[id];

        _requireExists(sub, id);
        if (msg.sender != sub.subscriber) revert NotSubscriber(id);
        _requireStatus(sub, Status.Active);

        address subscriber = sub.subscriber;
        uint256 refund     = sub.reward;

        sub.status   = Status.Cancelled;
        totalLocked -= refund;

        claimableBalance[subscriber] += refund;
        totalClaimable               += refund;

        emit SubscriptionCancelled(id, subscriber);
    }

    function expireSubscription(uint256 id) external nonReentrant {
        Subscription storage sub = _subscriptions[id];

        _requireExists(sub, id);
        _requireStatus(sub, Status.Active);
        if (block.timestamp < sub.expiry) revert NotExpired(id, sub.expiry);

        address subscriber = sub.subscriber;
        uint256 refund     = sub.reward;

        sub.status   = Status.Expired;
        totalLocked -= refund;

        claimableBalance[subscriber] += refund;
        totalClaimable               += refund;

        emit SubscriptionExpired(id);
    }

    function withdraw() external nonReentrant {
        uint256 amount = claimableBalance[msg.sender];
        if (amount == 0) revert NothingToWithdraw();

        claimableBalance[msg.sender] = 0;
        totalClaimable               -= amount;

        emit BalanceWithdrawn(msg.sender, amount);

        (bool success, ) = msg.sender.call{value: amount}("");
        if (!success) revert TransferFailed();
    }

    function withdrawFees() external onlyOwner nonReentrant {
        uint256 amount = accumulatedFees;
        if (amount == 0) revert NoFeesToWithdraw();

        accumulatedFees = 0;

        emit FeesWithdrawn(msg.sender, amount);

        (bool success, ) = msg.sender.call{value: amount}("");
        if (!success) revert TransferFailed();
    }

    function updateChallengePeriod(uint256 newPeriod) external onlyOwner {
        _validateChallengePeriod(newPeriod);
        challengePeriod = newPeriod;
        emit ChallengePeriodUpdated(newPeriod);
    }

    function rescueETH() external onlyOwner nonReentrant {
        uint256 accounted = totalLocked + accumulatedFees + totalClaimable;
        if (address(this).balance <= accounted) revert NothingToRescue();
        uint256 excess = address(this).balance - accounted;

        emit ETHRescued(msg.sender, excess);

        (bool success, ) = owner().call{value: excess}("");
        if (!success) revert TransferFailed();
    }

    function getSubscription(uint256 id) external view returns (Subscription memory) {
        return _subscriptions[id];
    }

    function getSubscriberSubscriptions(address subscriber)
        external view returns (uint256[] memory)
    {
        return _subscriberSubscriptions[subscriber];
    }

    function getExecutorStakeRequired(uint256 id) external view returns (uint256) {
        Subscription storage sub = _subscriptions[id];
        _requireExists(sub, id);
        return _calcStake(sub.reward);
    }

    function _requireExists(Subscription storage sub, uint256 id) internal view {
        if (sub.subscriber == address(0)) revert SubscriptionNotFound(id);
    }

    function _requireStatus(Subscription storage sub, Status required) internal view {
        if (sub.status != required) {
            revert WrongStatus(sub.id, sub.status, required);
        }
    }

    function _calcStake(uint256 netReward) internal pure returns (uint256) {
        uint256 stake = (netReward * EXECUTOR_STAKE_BPS) / BPS_DENOMINATOR;
        return stake < MIN_STAKE ? MIN_STAKE : stake;
    }

    function _validateChallengePeriod(uint256 period) internal pure {
        if (period < MIN_CHALLENGE || period > MAX_CHALLENGE) {
            revert InvalidChallengePeriod();
        }
    }
}
