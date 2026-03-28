// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @dev Minimal deployed contract used as targetContract in tests.
///      createSubscription requires targetContract.code.length > 0,
///      so tests cannot use an EOA address any more.
contract MockTarget {
    event Transfer(address indexed from, address indexed to, uint256 value);

    function emitTransfer(address from, address to, uint256 value) external {
        emit Transfer(from, to, value);
    }
}
