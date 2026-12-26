// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

/// Stands in for a wallet that does a batch whole or not at all. For trying
/// things out only.
contract Whole {
    struct Call { address to; uint256 value; bytes data; }
    receive() external payable {}
    function run(Call[] calldata calls) external {
        for (uint256 i; i < calls.length; i++) { (bool ok,) = calls[i].to.call{value: calls[i].value}(calls[i].data); require(ok, "whole batch"); }
    }
}
