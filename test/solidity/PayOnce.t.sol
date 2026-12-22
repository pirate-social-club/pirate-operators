// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.30;
import "../../contracts/PayOnce.sol";
import "../../contracts/test/PaymentToken.sol";

// Failures listed before the code: paying twice, paying after a cancellation,
// cancelling after a payment, one account using or spending for another, a
// token that lies, takes a fee, calls back or keeps an allowance, a failed
// payment that leaves a record or an allowance, and a record that does not say
// which block and which outcome it stands for.

interface PayOnceVm {
    struct Log {
        bytes32[] topics;
        bytes data;
        address emitter;
    }

    function roll(uint256) external;
    function recordLogs() external;
    function getRecordedLogs() external returns (Log[] memory);
}

/// @dev Stands in for a wallet account: every call in the list, or none.
contract PayOncePayer {
    function batch(address[] calldata targets, bytes[] calldata data) external {
        for (uint256 i = 0; i < targets.length; i++) {
            (bool ok, bytes memory result) = targets[i].call(data[i]);
            if (!ok) {
                assembly {
                    revert(add(result, 32), mload(result))
                }
            }
        }
    }
}

/// @dev A token whose transferFrom misbehaves in one chosen way.
contract PayOnceOddToken {
    enum Mode {
        Normal,
        ReturnsFalse,
        Reverts,
        ReturnsTrueWithoutMoving,
        TakesFee,
        ReturnsNothing,
        ReturnsShortData,
        ReturnsLongData,
        ReturnsTwo,
        KeepsAllowance,
        CallsBack
    }

    Mode public mode;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    address callbackPayer;
    address callbackTarget;
    bytes callbackData;
    bool public callbackSucceeded;
    bytes4 public callbackError;

    function setMode(Mode value) external {
        mode = value;
    }

    function setCallback(address payer, address target, bytes calldata data) external {
        callbackPayer = payer;
        callbackTarget = target;
        callbackData = data;
    }

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external {
        if (mode == Mode.Reverts) revert("token_refused");
        if (mode == Mode.ReturnsFalse) _return(0, 32);
        if (mode == Mode.CallsBack) _callBack();
        require(allowance[from][msg.sender] >= amount, "allowance");
        if (mode != Mode.KeepsAllowance) allowance[from][msg.sender] -= amount;
        if (mode != Mode.ReturnsTrueWithoutMoving) {
            balanceOf[from] -= amount;
            balanceOf[to] += mode == Mode.TakesFee ? amount - 1 : amount;
        }
        if (mode == Mode.ReturnsNothing) return;
        if (mode == Mode.ReturnsShortData) _return(1, 31);
        if (mode == Mode.ReturnsLongData) _return(1, 64);
        if (mode == Mode.ReturnsTwo) _return(2, 32);
        _return(1, 32);
    }

    function _callBack() internal {
        address[] memory targets = new address[](1);
        bytes[] memory data = new bytes[](1);
        targets[0] = callbackTarget;
        data[0] = callbackData;
        bytes memory result;
        (callbackSucceeded, result) = callbackPayer.call(abi.encodeCall(PayOncePayer.batch, (targets, data)));
        callbackError = result.length >= 4 ? bytes4(result) : bytes4(0);
    }

    function _return(uint256 value, uint256 size) internal pure {
        assembly {
            mstore(0, value)
            mstore(32, 0)
            return(0, size)
        }
    }
}

contract PayOnceTest {
    PayOnceVm constant vm = PayOnceVm(address(uint160(uint256(keccak256("hevm cheat code")))));
    bytes32 constant ID = keccak256("payment");
    address constant RECIPIENT = address(0xBEEF);
    uint256 constant AMOUNT = 250;
    uint256 constant FLOAT = 10_000;
    PayOnce payOnce;
    TestPaymentToken token;
    PayOnceOddToken odd;
    PayOncePayer payer;
    PayOncePayer other;

    function setUp() public {
        vm.roll(1_234_567);
        payOnce = new PayOnce();
        token = new TestPaymentToken();
        odd = new PayOnceOddToken();
        payer = new PayOncePayer();
        other = new PayOncePayer();
        token.mint(address(payer), FLOAT);
        token.mint(address(other), FLOAT);
        odd.mint(address(payer), FLOAT);
    }

    // The two calls that the wallet is asked to approve, as one batch.
    function tryPay(PayOncePayer from, bytes32 id, address asset, address to, uint256 amount)
        internal
        returns (bool ok, bytes memory result)
    {
        address[] memory targets = new address[](2);
        bytes[] memory data = new bytes[](2);
        targets[0] = asset;
        data[0] = abi.encodeWithSignature("approve(address,uint256)", address(payOnce), amount);
        targets[1] = address(payOnce);
        data[1] = abi.encodeCall(PayOnce.pay, (id, asset, to, amount));
        return address(from).call(abi.encodeCall(PayOncePayer.batch, (targets, data)));
    }

    function tryOne(PayOncePayer from, address target, bytes memory call)
        internal
        returns (bool ok, bytes memory result)
    {
        address[] memory targets = new address[](1);
        bytes[] memory data = new bytes[](1);
        targets[0] = target;
        data[0] = call;
        return address(from).call(abi.encodeCall(PayOncePayer.batch, (targets, data)));
    }

    function tryCancel(PayOncePayer from, bytes32 id) internal returns (bool ok, bytes memory result) {
        return tryOne(from, address(payOnce), abi.encodeCall(PayOnce.cancel, (id)));
    }

    function requireError(bool ok, bytes memory result, bytes4 expected) internal pure {
        require(!ok, "should_fail");
        require(result.length == 4 && bytes4(result) == expected, "wrong_error");
    }

    function requireUntouched(address asset, address to) internal view {
        require(payOnce.records(address(payer), ID) == 0, "record_kept");
        require(TestPaymentToken(asset).allowance(address(payer), address(payOnce)) == 0, "allowance_kept");
        require(TestPaymentToken(asset).balanceOf(address(payer)) == FLOAT, "payer_balance");
        require(TestPaymentToken(asset).balanceOf(to) == 0, "recipient_balance");
    }

    function refuseOdd(PayOnceOddToken.Mode mode, bytes4 expected) internal {
        odd.setMode(mode);
        (bool ok, bytes memory result) = tryPay(payer, ID, address(odd), RECIPIENT, AMOUNT);
        requireError(ok, result, expected);
        requireUntouched(address(odd), RECIPIENT);
    }

    function testPaysExactlyOnceAndRecordsBlockAndStatus() public {
        vm.recordLogs();
        (bool ok,) = tryPay(payer, ID, address(token), RECIPIENT, AMOUNT);
        require(ok, "paid");
        PayOnceVm.Log[] memory logs = vm.getRecordedLogs();

        require(payOnce.records(address(payer), ID) == (uint256(1_234_567) << 8) | 1, "record");
        require(token.balanceOf(RECIPIENT) == AMOUNT, "recipient_balance");
        require(token.balanceOf(address(payer)) == FLOAT - AMOUNT, "payer_balance");
        require(token.allowance(address(payer), address(payOnce)) == 0, "allowance");

        // Approval, Paid, Transfer. The server relies on Paid coming before Transfer.
        require(logs.length == 3, "log_count");
        require(logs[1].emitter == address(payOnce), "paid_emitter");
        require(logs[1].topics.length == 4, "paid_topics");
        require(logs[1].topics[0] == keccak256("Paid(address,bytes32,address,address,uint256)"), "paid_event");
        require(logs[1].topics[1] == bytes32(uint256(uint160(address(payer)))), "paid_payer");
        require(logs[1].topics[2] == ID, "paid_id");
        require(logs[1].topics[3] == bytes32(uint256(uint160(RECIPIENT))), "paid_recipient");
        require(keccak256(logs[1].data) == keccak256(abi.encode(address(token), AMOUNT)), "paid_data");
        require(logs[2].emitter == address(token), "transfer_emitter");
        require(logs[2].topics[0] == keccak256("Transfer(address,address,uint256)"), "transfer_event");
    }

    function testCancelRecordsBlockAndStatusAndMovesNothing() public {
        vm.recordLogs();
        (bool ok,) = tryCancel(payer, ID);
        require(ok, "cancelled");
        PayOnceVm.Log[] memory logs = vm.getRecordedLogs();
        require(payOnce.records(address(payer), ID) == (uint256(1_234_567) << 8) | 2, "record");
        require(logs.length == 1 && logs[0].emitter == address(payOnce), "one_event");
        require(logs[0].topics.length == 3, "cancelled_topics");
        require(logs[0].topics[0] == keccak256("Cancelled(address,bytes32)"), "cancelled_event");
        require(logs[0].topics[1] == bytes32(uint256(uint160(address(payer)))), "cancelled_payer");
        require(logs[0].topics[2] == ID, "cancelled_id");
        require(token.balanceOf(address(payer)) == FLOAT, "payer_balance");
    }

    function testReplayFailsEvenWithOtherTermsAndKeepsTheFirstRecord() public {
        (bool ok,) = tryPay(payer, ID, address(token), RECIPIENT, AMOUNT);
        require(ok, "paid");
        uint256 record = payOnce.records(address(payer), ID);
        vm.roll(1_234_600);
        bytes memory result;
        (ok, result) = tryPay(payer, ID, address(token), RECIPIENT, AMOUNT);
        requireError(ok, result, PayOnce.AlreadyUsed.selector);
        (ok, result) = tryPay(payer, ID, address(token), address(0xCAFE), AMOUNT + 1);
        requireError(ok, result, PayOnce.AlreadyUsed.selector);
        require(payOnce.records(address(payer), ID) == record, "record_changed");
        require(token.balanceOf(RECIPIENT) == AMOUNT, "paid_twice");
        require(token.balanceOf(address(0xCAFE)) == 0, "paid_other");
        require(token.allowance(address(payer), address(payOnce)) == 0, "allowance");
    }

    function testCancelThenPayFails() public {
        (bool ok,) = tryCancel(payer, ID);
        require(ok, "cancelled");
        bytes memory result;
        (ok, result) = tryPay(payer, ID, address(token), RECIPIENT, AMOUNT);
        requireError(ok, result, PayOnce.AlreadyUsed.selector);
        (ok, result) = tryCancel(payer, ID);
        requireError(ok, result, PayOnce.AlreadyUsed.selector);
        require(payOnce.records(address(payer), ID) & 0xff == 2, "still_cancelled");
        require(token.balanceOf(RECIPIENT) == 0, "paid");
        require(token.allowance(address(payer), address(payOnce)) == 0, "allowance");
    }

    function testPayThenCancelFails() public {
        (bool ok,) = tryPay(payer, ID, address(token), RECIPIENT, AMOUNT);
        require(ok, "paid");
        bytes memory result;
        (ok, result) = tryCancel(payer, ID);
        requireError(ok, result, PayOnce.AlreadyUsed.selector);
        require(payOnce.records(address(payer), ID) & 0xff == 1, "still_paid");
    }

    function testRefusesZeroAndLargestAmounts() public {
        (bool ok, bytes memory result) = tryPay(payer, ID, address(token), RECIPIENT, 0);
        requireError(ok, result, PayOnce.InvalidPayment.selector);
        (ok, result) = tryPay(payer, ID, address(token), RECIPIENT, type(uint256).max);
        requireError(ok, result, PayOnce.InvalidPayment.selector);
        requireUntouched(address(token), RECIPIENT);
    }

    function testRefusesBadRecipients() public {
        address[4] memory bad = [address(0), address(payer), address(token), address(payOnce)];
        for (uint256 i = 0; i < bad.length; i++) {
            (bool ok, bytes memory result) = tryPay(payer, ID, address(token), bad[i], AMOUNT);
            requireError(ok, result, PayOnce.InvalidPayment.selector);
        }
        requireUntouched(address(token), RECIPIENT);
    }

    function testRefusesTokenWithoutCode() public {
        (bool ok, bytes memory result) = tryPay(payer, ID, address(0xE0A), RECIPIENT, AMOUNT);
        requireError(ok, result, PayOnce.InvalidToken.selector);
        require(payOnce.records(address(payer), ID) == 0, "record_kept");
    }

    function testRefusesFalseReturn() public {
        refuseOdd(PayOnceOddToken.Mode.ReturnsFalse, PayOnce.TransferFailed.selector);
    }

    function testRefusesRevertingToken() public {
        refuseOdd(PayOnceOddToken.Mode.Reverts, PayOnce.TransferFailed.selector);
    }

    function testRefusesShortAndLongReturnData() public {
        refuseOdd(PayOnceOddToken.Mode.ReturnsShortData, PayOnce.TransferFailed.selector);
        refuseOdd(PayOnceOddToken.Mode.ReturnsLongData, PayOnce.TransferFailed.selector);
    }

    // 32 bytes that are not a boolean stop in the decoder, which has no error name.
    function testRefusesReturnValueThatIsNotABoolean() public {
        odd.setMode(PayOnceOddToken.Mode.ReturnsTwo);
        (bool ok, bytes memory result) = tryPay(payer, ID, address(odd), RECIPIENT, AMOUNT);
        require(!ok && result.length == 0, "should_fail");
        requireUntouched(address(odd), RECIPIENT);
    }

    function testRefusesTokenThatMovesNothingOrTakesAFee() public {
        refuseOdd(PayOnceOddToken.Mode.ReturnsTrueWithoutMoving, PayOnce.WrongAmount.selector);
        refuseOdd(PayOnceOddToken.Mode.TakesFee, PayOnce.WrongAmount.selector);
    }

    function testRefusesTokenThatKeepsTheAllowance() public {
        refuseOdd(PayOnceOddToken.Mode.KeepsAllowance, PayOnce.AllowanceRemains.selector);
    }

    function testAcceptsTokenThatReturnsNothing() public {
        odd.setMode(PayOnceOddToken.Mode.ReturnsNothing);
        (bool ok,) = tryPay(payer, ID, address(odd), RECIPIENT, AMOUNT);
        require(ok, "paid");
        require(odd.balanceOf(RECIPIENT) == AMOUNT, "recipient_balance");
        require(odd.allowance(address(payer), address(payOnce)) == 0, "allowance");
    }

    function test_failedTransferKeepsNoRecordAndTheSameIdCanStillPay() public {
        token.blockRecipient(RECIPIENT, true);
        (bool ok, bytes memory result) = tryPay(payer, ID, address(token), RECIPIENT, AMOUNT);
        requireError(ok, result, PayOnce.TransferFailed.selector);
        requireUntouched(address(token), RECIPIENT);
        token.blockRecipient(RECIPIENT, false);
        (ok,) = tryPay(payer, ID, address(token), RECIPIENT, AMOUNT);
        require(ok, "paid");
    }

    function testRefusesMoreThanTheBalance() public {
        (bool ok, bytes memory result) = tryPay(payer, ID, address(token), RECIPIENT, FLOAT + 1);
        requireError(ok, result, PayOnce.TransferFailed.selector);
        requireUntouched(address(token), RECIPIENT);
    }

    // An older allowance is replaced on success. A failure puts it back as it was.
    function testOlderAllowanceIsReplacedOrRestored() public {
        bytes memory approveMore = abi.encodeCall(TestPaymentToken.approve, (address(payOnce), 900));
        (bool ok,) = tryOne(payer, address(token), approveMore);
        require(ok, "approved");
        token.blockRecipient(RECIPIENT, true);
        (ok,) = tryPay(payer, ID, address(token), RECIPIENT, AMOUNT);
        require(!ok, "should_fail");
        require(token.allowance(address(payer), address(payOnce)) == 900, "restored");
        token.blockRecipient(RECIPIENT, false);

        // Without a new approval, the larger allowance would remain, so it is refused.
        bytes memory payOnly = abi.encodeCall(PayOnce.pay, (ID, address(token), RECIPIENT, AMOUNT));
        bytes memory result;
        (ok, result) = tryOne(payer, address(payOnce), payOnly);
        requireError(ok, result, PayOnce.AllowanceRemains.selector);

        (ok,) = tryPay(payer, ID, address(token), RECIPIENT, AMOUNT);
        require(ok, "paid");
        require(token.allowance(address(payer), address(payOnce)) == 0, "replaced");
    }

    function testAccountsAreSeparate() public {
        (bool ok,) = tryCancel(other, ID);
        require(ok, "other_cancelled");
        require(payOnce.records(address(payer), ID) == 0, "payer_untouched");

        // Another account cannot spend an allowance that the payer gave.
        bytes memory approveExact = abi.encodeCall(TestPaymentToken.approve, (address(payOnce), AMOUNT));
        (ok,) = tryOne(payer, address(token), approveExact);
        require(ok, "approved");
        bytes32 otherId = keccak256("other payment");
        bytes memory payOnly = abi.encodeCall(PayOnce.pay, (otherId, address(token), RECIPIENT, AMOUNT));
        bytes memory result;
        (ok, result) = tryOne(other, address(payOnce), payOnly);
        requireError(ok, result, PayOnce.TransferFailed.selector);
        require(token.balanceOf(address(payer)) == FLOAT, "payer_balance");

        (ok,) = tryPay(payer, ID, address(token), RECIPIENT, AMOUNT);
        require(ok, "payer_paid");
        require(payOnce.records(address(payer), ID) & 0xff == 1, "payer_status");
        require(payOnce.records(address(other), ID) & 0xff == 2, "other_status");
    }

    function testCallbackCannotUseTheIdAgain() public {
        odd.setMode(PayOnceOddToken.Mode.CallsBack);
        odd.setCallback(
            address(payer), address(payOnce), abi.encodeCall(PayOnce.pay, (ID, address(odd), RECIPIENT, AMOUNT))
        );
        (bool ok,) = tryPay(payer, ID, address(odd), RECIPIENT, AMOUNT);
        require(ok, "paid");
        require(!odd.callbackSucceeded(), "callback_paid");
        require(odd.callbackError() == PayOnce.AlreadyUsed.selector, "callback_error");
        require(odd.balanceOf(RECIPIENT) == AMOUNT, "paid_twice");
    }
}
