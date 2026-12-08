// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.30;

/// @dev Test-only stand-in for a sponsored EIP-7702 smart account (modeling
/// MOSS on MegaETH 6343): verifies ERC-1271 for its own address and executes
/// an atomic batch of calls in one transaction when authorized by its key.
contract BatchCallAccount {
    struct Call {
        address target;
        uint256 value;
        bytes data;
    }

    uint256 public nonce;

    function batchDigest(Call[] calldata calls, uint256 expectedNonce) public view returns (bytes32) {
        return keccak256(abi.encode(block.chainid, address(this), expectedNonce, keccak256(abi.encode(calls))));
    }

    function executeBatch(Call[] calldata calls, bytes calldata signature) external payable {
        uint256 currentNonce = nonce;
        bytes32 digest = batchDigest(calls, currentNonce);
        require(_isSelfSignature(digest, signature), "invalid_signature");
        nonce = currentNonce + 1;
        for (uint256 i = 0; i < calls.length; i++) {
            (bool ok, bytes memory ret) = calls[i].target.call{value: calls[i].value}(calls[i].data);
            if (!ok) {
                assembly {
                    revert(add(ret, 32), mload(ret))
                }
            }
        }
    }

    function isValidSignature(bytes32 digest, bytes calldata signature) external view returns (bytes4) {
        return _isSelfSignature(digest, signature) ? bytes4(0x1626ba7e) : bytes4(0xffffffff);
    }

    function _isSelfSignature(bytes32 digest, bytes calldata signature) internal view returns (bool) {
        if (signature.length != 65) return false;
        bytes32 r = bytes32(signature[0:32]);
        bytes32 s = bytes32(signature[32:64]);
        uint8 v = uint8(signature[64]);
        return ecrecover(digest, v, r, s) == address(this);
    }
}
