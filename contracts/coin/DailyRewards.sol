// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {IERC20} from "../../node_modules/@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "../../node_modules/@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable, Ownable2Step} from "../../node_modules/@openzeppelin/contracts/access/Ownable2Step.sol";
import {EIP712} from "../../node_modules/@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ECDSA} from "../../node_modules/@openzeppelin/contracts/utils/cryptography/ECDSA.sol";

/// Holds one community's reward coins and sends them where members say.
///
/// Until then a member's coins are a balance on the community's server, where
/// they are earned and spent. When a member sends some, the server signs that
/// one send. Each send has its own id and is paid exactly once and in full, so
/// a signature never expires. No member is named here, only the receiver.
///
/// Limits of trust: whoever holds the server's key can give away at most one
/// ceiling per calendar day (UTC), so two around midnight, until the owner
/// pauses or replaces the key. The owner can take the coins back at any time;
/// it is their money until it is paid out.
contract DailyRewards is Ownable2Step, EIP712 {
    using SafeERC20 for IERC20;

    bytes32 private constant SEND = keccak256("Send(bytes32 id,address to,uint256 amount)");

    IERC20 public immutable coin;

    address public signer;
    uint256 public dailyCeiling;
    bool public paused;

    /// Who got how much. The server compares this with its own books, so an id
    /// used up by a stolen key is never mistaken for a member's payment.
    struct Paid {
        address to;
        uint96 amount;
    }

    mapping(bytes32 id => Paid) public paid;
    uint256 public day;
    uint256 public sentToday;

    event Sent(bytes32 indexed id, address indexed to, uint256 amount);
    event SignerChanged(address signer);
    event DailyCeilingChanged(uint256 dailyCeiling);
    event PausedChanged(bool paused);
    event TakenBack(address indexed token, address indexed to, uint256 amount);

    error IsPaused();
    error WrongSignature();
    error AlreadySent();
    error OverTodaysCeiling();
    error ZeroAddress();
    error AmountInvalid();
    error CannotRenounce();

    constructor(address owner_, address signer_, uint256 dailyCeiling_, IERC20 coin_)
        Ownable(owner_)
        EIP712("DailyRewards", "1")
    {
        if (signer_ == address(0)) revert ZeroAddress();
        signer = signer_;
        dailyCeiling = dailyCeiling_;
        coin = coin_;
    }

    /// Anyone may submit this, so the server can pay the gas. A send that does
    /// not fit under today's ceiling is refused and works on a later day.
    function send(bytes32 id, address to, uint256 amount, bytes calldata signature) external {
        if (paused) revert IsPaused();
        if (paid[id].to != address(0)) revert AlreadySent();
        if (to == address(0)) revert ZeroAddress();
        if (amount == 0 || amount > type(uint96).max) revert AmountInvalid();
        if (ECDSA.recover(sendHash(id, to, amount), signature) != signer) revert WrongSignature();

        uint256 now_ = block.timestamp / 1 days;
        if (now_ != day) (day, sentToday) = (now_, 0);
        if (sentToday + amount > dailyCeiling) revert OverTodaysCeiling();

        // Checked above to fit.
        // forge-lint: disable-next-line(unsafe-typecast)
        paid[id] = Paid(to, uint96(amount));
        sentToday += amount;
        coin.safeTransfer(to, amount);
        emit Sent(id, to, amount);
    }

    /// What can still be sent today.
    function leftToday() external view returns (uint256) {
        uint256 used = block.timestamp / 1 days == day ? sentToday : 0;
        return paused || used >= dailyCeiling ? 0 : dailyCeiling - used;
    }

    /// What an address holds and which sends were paid, all from one moment, so
    /// coins on their way are never counted twice or missed.
    function look(address who, bytes32[] calldata ids) external view returns (uint256 there, Paid[] memory was) {
        there = coin.balanceOf(who);
        was = new Paid[](ids.length);
        for (uint256 i; i < ids.length; i++) {
            was[i] = paid[ids[i]];
        }
    }

    /// What the server signs.
    function sendHash(bytes32 id, address to, uint256 amount) public view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(SEND, id, to, amount)));
    }

    function setSigner(address signer_) external onlyOwner {
        if (signer_ == address(0)) revert ZeroAddress();
        signer = signer_;
        emit SignerChanged(signer_);
    }

    function setDailyCeiling(uint256 dailyCeiling_) external onlyOwner {
        dailyCeiling = dailyCeiling_;
        emit DailyCeilingChanged(dailyCeiling_);
    }

    /// For adding coins: two approvals prepared side by side both count, and an
    /// old one cannot undo a ceiling that was lowered since.
    function raiseDailyCeiling(uint256 by) external onlyOwner {
        dailyCeiling += by;
        emit DailyCeilingChanged(dailyCeiling);
    }

    function setPaused(bool paused_) external onlyOwner {
        paused = paused_;
        emit PausedChanged(paused_);
    }

    /// Reward coins, or the ETH that trading fees brought here (as WETH).
    function takeBack(IERC20 token, address to, uint256 amount) external onlyOwner {
        if (to == address(0)) revert ZeroAddress();
        token.safeTransfer(to, amount);
        emit TakenBack(address(token), to, amount);
    }

    /// Without an owner nobody could ever stop a stolen key.
    function renounceOwnership() public pure override {
        revert CannotRenounce();
    }
}
