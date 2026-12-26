// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

/// Puts an account's payments in a row. The first call of a batch names the
/// payment before it and goes through only if that really is the last one. So of
/// all approvals that name the same one, a single one can ever go through. No
/// money passes through here, nobody owns it, and nobody can do anything for
/// another account. It says that a batch went, never what was paid: that stands
/// in the token's own record of the same transaction.
contract OneAtATime {
    mapping(address account => mapping(bytes32 line => bytes32)) private _last;
    mapping(address account => mapping(bytes32 line => mapping(bytes32 what => uint256))) private _at;

    event Went(address indexed account, bytes32 indexed line, bytes32 indexed what, bytes32 before, uint256 until);

    error NotNow();

    /// `what` is the fingerprint of `before`, `until` and every call behind this one.
    function take(address account, bytes32 line, bytes32 before, bytes32 what, uint256 until) external {
        if (msg.sender != account || block.timestamp > until || what == 0 || _at[account][line][what] != 0 || _last[account][line] != before) revert NotNow();
        _last[account][line] = what;
        _at[account][line][what] = block.number;
        emit Went(account, line, what, before, until);
    }

    /// The last payment and its block, the block of `what`, zero if it never went,
    /// and the block that says all this: one answer, so nothing changes in between.
    function look(address account, bytes32 line, bytes32 what) external view returns (bytes32 last, uint256 lastAt, uint256 at, uint256 number, uint256 time) {
        last = _last[account][line];
        return (last, _at[account][line][last], _at[account][line][what], block.number, block.timestamp);
    }
}
