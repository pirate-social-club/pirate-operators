// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.30;

/// @title Disposable staging controller account
/// @notice A minimal ERC-1271 contract account for staging rehearsals of the
/// Wizard approvals, member sign-in and the atomic community activation. It is
/// deployed by an ordinary transaction; nothing is injected into an existing
/// address and no EIP-7702 delegation is involved.
///
/// One immutable owner key controls the account. ERC-1271 accepts only owner
/// signatures over this account's EIP-712 wrapper, which binds the chain and
/// this address, so a key signature made for another purpose, account or chain
/// is refused. Any sponsor may send an owner-signed batch; the nonce and the
/// deadline are part of the signed digest, and every call succeeds or the whole
/// batch reverts. An empty batch spends a nonce and so cancels an unsent
/// signature. No ether can enter: there is no payable function and no receive.
/// The constructor refuses every chain except MegaETH testnet 6343 and Anvil
/// 31337.
contract StagingControllerAccount {
    struct Call {
        address target;
        bytes data;
    }

    bytes32 private constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 private constant NAME_HASH = keccak256("Pirate Staging Controller");
    bytes32 private constant VERSION_HASH = keccak256("1");
    bytes32 private constant SIGNATURE_TYPEHASH = keccak256("StagingControllerSignature(bytes32 digest)");
    bytes32 private constant CALL_TYPEHASH = keccak256("Call(address target,bytes data)");
    bytes32 private constant BATCH_TYPEHASH =
        keccak256("StagingControllerBatch(Call[] calls,uint256 nonce,uint256 deadline)Call(address target,bytes data)");
    bytes4 private constant ERC1271_MAGIC = 0x1626ba7e;
    bytes4 private constant ERC1271_REFUSED = 0xffffffff;
    /// @dev secp256k1 group order divided by two; larger s values are malleable.
    uint256 private constant HALF_ORDER =
        0x7fffffff_ffffffff_ffffffff_ffffffff_5d576e73_57a4501d_dfe92f46_681b20a0;

    address public immutable owner;
    uint256 public nonce;

    event BatchExecuted(uint256 indexed batchNonce, bytes32 indexed digest);

    error ZeroOwner();
    error ChainRefused();
    error BatchExpired();
    error InvalidSignature();
    error TargetWithoutCode(uint256 index);

    constructor(address key) {
        // Staging only: MegaETH testnet 6343 or Anvil 31337.
        if (block.chainid != 6343 && block.chainid != 31337) revert ChainRefused();
        if (key == address(0)) revert ZeroOwner();
        owner = key;
    }

    function domainSeparator() public view returns (bytes32) {
        return keccak256(abi.encode(DOMAIN_TYPEHASH, NAME_HASH, VERSION_HASH, block.chainid, address(this)));
    }

    /// @notice The digest the owner key signs for an ERC-1271 check of `digest`.
    function signatureDigest(bytes32 digest) public view returns (bytes32) {
        return _typed(keccak256(abi.encode(SIGNATURE_TYPEHASH, digest)));
    }

    /// @notice The digest the owner key signs to authorize `calls` at `expectedNonce`.
    function batchDigest(Call[] calldata calls, uint256 expectedNonce, uint256 deadline) public view returns (bytes32) {
        bytes32[] memory hashes = new bytes32[](calls.length);
        for (uint256 i = 0; i < calls.length; ++i) {
            hashes[i] = keccak256(abi.encode(CALL_TYPEHASH, calls[i].target, keccak256(calls[i].data)));
        }
        return _typed(keccak256(abi.encode(BATCH_TYPEHASH, keccak256(abi.encodePacked(hashes)), expectedNonce, deadline)));
    }

    function executeBatch(Call[] calldata calls, uint256 deadline, bytes calldata signature) external {
        if (block.timestamp > deadline) revert BatchExpired();
        uint256 current = nonce;
        bytes32 digest = batchDigest(calls, current, deadline);
        if (!_signedByOwner(digest, signature)) revert InvalidSignature();
        nonce = current + 1;
        for (uint256 i = 0; i < calls.length; ++i) {
            // A call to an address without code would succeed and do nothing.
            if (calls[i].target.code.length == 0) revert TargetWithoutCode(i);
            (bool ok, bytes memory reason) = calls[i].target.call(calls[i].data);
            if (!ok) {
                assembly {
                    revert(add(reason, 32), mload(reason))
                }
            }
        }
        emit BatchExecuted(current, digest);
    }

    function isValidSignature(bytes32 digest, bytes calldata signature) external view returns (bytes4) {
        return _signedByOwner(signatureDigest(digest), signature) ? ERC1271_MAGIC : ERC1271_REFUSED;
    }

    function _typed(bytes32 structHash) private view returns (bytes32) {
        return keccak256(abi.encodePacked("\x19\x01", domainSeparator(), structHash));
    }

    /// @dev Exactly 65 bytes, low s and v 27 or 28; anything else is refused
    /// without reverting, so ERC-1271 callers always get an answer.
    function _signedByOwner(bytes32 digest, bytes calldata signature) private view returns (bool) {
        if (signature.length != 65) return false;
        bytes32 r = bytes32(signature[0:32]);
        bytes32 s = bytes32(signature[32:64]);
        uint8 v = uint8(signature[64]);
        if (uint256(s) > HALF_ORDER || (v != 27 && v != 28)) return false;
        address signer = ecrecover(digest, v, r, s);
        return signer != address(0) && signer == owner;
    }
}
