// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.30;

interface IPayOnceToken {
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function balanceOf(address owner) external view returns (uint256);
    function allowance(address owner, address spender) external view returns (uint256);
}

/// @notice Each payer can use an ID once, either to pay or to cancel.
/// There is no owner, no upgrade and no held balance. Only the caller's own
/// tokens can move, so an allowance given to this contract is of no use to
/// anyone else.
contract PayOnce {
    uint256 private constant PAID = 1;
    uint256 private constant CANCELLED = 2;

    /// @notice Zero while the ID is unused, then (block number << 8) | status.
    /// Status 1 is paid and 2 is cancelled. A record never changes again.
    mapping(address payer => mapping(bytes32 id => uint256 record)) public records;

    event Paid(address indexed payer, bytes32 indexed id, address indexed recipient, address token, uint256 amount);
    event Cancelled(address indexed payer, bytes32 indexed id);

    error AlreadyUsed();
    error InvalidPayment();
    error InvalidToken();
    error TransferFailed();
    error WrongAmount();
    error AllowanceRemains();

    /// @notice Pay `amount` from the caller to `recipient`. The caller approves
    /// exactly `amount` first, in the same batch.
    function pay(bytes32 id, address token, address recipient, uint256 amount) external {
        // Many tokens never reduce an allowance of the largest amount.
        if (
            amount == 0 || amount == type(uint256).max || recipient == address(0) || recipient == msg.sender
                || recipient == token || recipient == address(this)
        ) revert InvalidPayment();
        if (token.code.length == 0) revert InvalidToken();
        // Recorded before the token runs, so a callback meets a used ID. A failed
        // transfer reverts both the record and the event.
        _record(id, PAID);
        emit Paid(msg.sender, id, recipient, token, amount);

        uint256 held = IPayOnceToken(token).balanceOf(recipient);
        (bool ok, bytes memory result) =
            token.call(abi.encodeCall(IPayOnceToken.transferFrom, (msg.sender, recipient, amount)));
        if (!ok || (result.length != 0 && (result.length != 32 || !abi.decode(result, (bool))))) {
            revert TransferFailed();
        }
        uint256 current = IPayOnceToken(token).balanceOf(recipient);
        if (current < held || current - held != amount) revert WrongAmount();
        if (IPayOnceToken(token).allowance(msg.sender, address(this)) != 0) revert AllowanceRemains();
    }

    /// @notice Use up an ID without paying. A payment with it can then never succeed.
    function cancel(bytes32 id) external {
        _record(id, CANCELLED);
        emit Cancelled(msg.sender, id);
    }

    function _record(bytes32 id, uint256 status) private {
        if (records[msg.sender][id] != 0) revert AlreadyUsed();
        records[msg.sender][id] = (block.number << 8) | status;
    }
}
