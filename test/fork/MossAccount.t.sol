// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Test} from "../../node_modules/forge-std/src/Test.sol";
import {OneAtATime} from "../../contracts/coin/OneAtATime.sol";

interface IAccount { struct Call { address to; uint256 value; bytes data; } function execute(bytes32 mode, bytes calldata data) external payable; }

/// Runs the code that MOSS accounts point to, in a local copy of the network.
/// No wallet, key or signature of anybody: the account is one made here.
contract MossAccountTest is Test {
    address constant PROXY = 0xF655611ABe392f35CBB36181D920A302c4DF2284;
    bytes32 constant BATCH = 0x0100000000007821000100000000000000000000000000000000000000000000;
    bytes32 constant L = keccak256("harbor");
    OneAtATime one; address me; address to = address(0xB0B0B0B0);

    function setUp() public {
        one = new OneAtATime(); me = makeAddr("an account made here"); vm.deal(me, 1 ether);
        assertGt(PROXY.code.length, 0, "no such code on this network");
        vm.etch(me, abi.encodePacked(hex"ef0100", PROXY));
    }
    function take(bytes32 before, bytes32 what) internal view returns (IAccount.Call memory) { return IAccount.Call(address(one), 0, abi.encodeCall(one.take, (me, L, before, what, type(uint256).max))); }
    function last() internal view returns (bytes32 w) { (w,,,,) = one.look(me, L, 0); }
    function run(IAccount.Call memory a, IAccount.Call memory b) internal returns (bool ok, bytes memory why) {
        IAccount.Call[] memory c = new IAccount.Call[](2); (c[0], c[1]) = (a, b);
        vm.prank(me); (ok, why) = me.call(abi.encodeCall(IAccount.execute, (BATCH, abi.encode(c))));
    }
    function test_goodAndPayment() public {
        (bool ok,) = run(take(0, "a"), IAccount.Call(to, 1, "")); assertTrue(ok); assertEq(last(), "a"); assertEq(to.balance, 1);
        (ok,) = run(take("a", "b"), IAccount.Call(to, 0, "")); assertTrue(ok); assertEq(last(), "b");
    }
    function test_lastCallFails() public {
        (bool ok, bytes memory why) = run(take(0, "a"), take("never", "b")); assertFalse(ok); assertEq(bytes4(why), OneAtATime.NotNow.selector); assertEq(last(), 0);
        (ok,) = run(take(0, "a"), IAccount.Call(to, 2 ether, "")); assertFalse(ok); assertEq(last(), 0); assertEq(to.balance, 0);
    }
    function test_firstCallFails() public {
        (bool ok, bytes memory why) = run(take("never", "b"), IAccount.Call(to, 1, "")); assertFalse(ok); assertEq(bytes4(why), OneAtATime.NotNow.selector); assertEq(to.balance, 0);
        (ok,) = run(take("never", "b"), take(0, "a")); assertFalse(ok); assertEq(last(), 0);
    }
}
