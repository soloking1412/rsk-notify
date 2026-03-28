// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "../EventSubscriptionRegistry.sol";

/// @dev Reentrancy test helper. Re-enters registry.withdraw() from receive()
///      to attempt a double-spend. ReentrancyGuard + CEI should block it.
contract MaliciousReceiver {
    EventSubscriptionRegistry public registry;
    uint256 public targetId;
    bool public attacking;

    constructor(address registryAddress) {
        registry = EventSubscriptionRegistry(payable(registryAddress));
    }

    receive() external payable {
        if (attacking && targetId != 0) {
            try registry.withdraw() {} catch {}
        }
    }

    function subscribe(
        address targetContract,
        bytes32 eventSignatureHash,
        bytes32 conditionHash,
        uint256 expiry,
        address allowedExecutor
    ) external payable {
        registry.createSubscription{value: msg.value}(
            targetContract,
            eventSignatureHash,
            conditionHash,
            expiry,
            allowedExecutor
        );
    }

    function trigger(uint256 id, bytes calldata proof) external payable {
        targetId = id;
        registry.triggerSubscription{value: msg.value}(id, proof);
    }

    function settle(uint256 id) external {
        attacking = true;
        targetId = id;
        registry.settleSubscription(id);
        registry.withdraw();
        attacking = false;
    }

    function cancel(uint256 id) external {
        attacking = true;
        targetId = id;
        registry.cancelSubscription(id);
        registry.withdraw();
        attacking = false;
    }
}
