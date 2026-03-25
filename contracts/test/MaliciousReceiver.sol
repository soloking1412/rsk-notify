// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "../EventSubscriptionRegistry.sol";

/// @dev Test helper: attempts to re-enter the registry on ETH receive
contract MaliciousReceiver {
    EventSubscriptionRegistry public registry;
    uint256 public targetId;
    bool public attacking;

    constructor(address registryAddress) {
        registry = EventSubscriptionRegistry(registryAddress);
    }

    receive() external payable {
        if (attacking && targetId != 0) {
            // Try to re-enter — should revert due to ReentrancyGuard
            try registry.settleSubscription(targetId) {} catch {}
            try registry.cancelSubscription(targetId) {} catch {}
        }
    }

    function subscribe(
        address targetContract,
        bytes32 eventSignatureHash,
        bytes32 conditionHash,
        uint256 expiry
    ) external payable {
        registry.createSubscription{value: msg.value}(
            targetContract,
            eventSignatureHash,
            conditionHash,
            expiry
        );
    }

    function trigger(uint256 id, bytes calldata proof) external {
        targetId = id;
        registry.triggerSubscription(id, proof);
    }

    function settle(uint256 id) external {
        attacking = true;
        targetId = id;
        registry.settleSubscription(id);
        attacking = false;
    }

    function cancel(uint256 id) external {
        attacking = true;
        targetId = id;
        registry.cancelSubscription(id);
        attacking = false;
    }
}
