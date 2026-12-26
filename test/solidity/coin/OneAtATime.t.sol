// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Test} from "../../../node_modules/forge-std/src/Test.sol";
import {ERC20} from "../../../node_modules/@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {OneAtATime} from "../../../contracts/coin/OneAtATime.sol";
import {Whole} from "./Whole.sol";

contract Token is ERC20("T", "T") { function mint(address to, uint256 n) external { _mint(to, n); } }

contract OneAtATimeTest is Test {
    OneAtATime one = new OneAtATime();
    Token t = new Token();
    Whole a = new Whole();
    bytes32 constant L = keccak256("harbor");
    address to = address(0xB0B);
    uint256 until = block.timestamp + 120;

    function setUp() public { t.mint(address(a), 100); vm.deal(address(a), 1 ether); }

    function what(address who, bytes32 line, bytes32 before, Whole.Call[] memory c) internal view returns (bytes32) {
        bytes6 nonce = hex"112233445566";
        bytes32 fingerprint = keccak256(abi.encode(bytes32("OneAtATime.v1"), block.chainid, one, who, line, before, until, nonce, c));
        return bytes32(bytes26(fingerprint)) | bytes32(uint256(uint48(nonce)));
    }
    function batch(bytes32 line, bytes32 before, Whole.Call memory pay) internal view returns (Whole.Call[] memory c, bytes32 w) {
        c = new Whole.Call[](2);
        Whole.Call[] memory behind = new Whole.Call[](1); behind[0] = pay;
        w = what(address(a), line, before, behind);
        c[0] = Whole.Call(address(one), 0, abi.encodeCall(one.take, (address(a), line, before, w, until)));
        c[1] = pay;
    }
    function coins(bytes32 line, bytes32 before, uint256 n) internal view returns (Whole.Call[] memory, bytes32) {
        return batch(line, before, Whole.Call(address(t), 0, abi.encodeCall(t.transfer, (to, n))));
    }
    function last() internal view returns (bytes32 w) { (w,,,,) = one.look(address(a), L, 0); }
    function fails(Whole.Call[] memory c) internal { vm.expectRevert("whole batch"); a.run(c); }

    function test_theSamePressedAgain() public {
        (Whole.Call[] memory c, bytes32 w) = coins(L, 0, 5);
        a.run(c); fails(c);
        assertEq(t.balanceOf(to), 5); assertEq(last(), w); (, uint256 lastAt, uint256 at,,) = one.look(address(a), L, w); assertEq(at, block.number); assertEq(lastAt, at);
    }

    /// Whoever has not seen that the first one went cannot make a second one, on
    /// any device and with any amount. Whoever has seen it can, also the same again.
    function test_aSecondOneNeedsToKnowTheFirst(uint8 other) public {
        uint256 m = bound(other, 1, 50);
        (Whole.Call[] memory c, bytes32 w) = coins(L, 0, 5); a.run(c);
        (Whole.Call[] memory blind,) = coins(L, 0, m); fails(blind); assertEq(t.balanceOf(to), 5);
        (Whole.Call[] memory again, bytes32 x) = coins(L, w, 5); assertTrue(x != w);
        a.run(again); fails(again); assertEq(t.balanceOf(to), 10);
    }

    /// The chain takes the first one back. What was prepared after it is worth
    /// nothing until that very one is there again.
    function test_aBlockIsTakenBack() public {
        (Whole.Call[] memory first, bytes32 w) = coins(L, 0, 5);
        (Whole.Call[] memory second,) = coins(L, w, 9);
        (Whole.Call[] memory rival,) = coins(L, 0, 7);
        uint256 s = vm.snapshotState(); a.run(first); vm.revertToState(s);
        fails(second); a.run(rival); fails(second); fails(first); assertEq(t.balanceOf(to), 7);
        vm.revertToState(s); a.run(first); a.run(second); assertEq(t.balanceOf(to), 14);
    }

    /// Its place is taken without a payment: then it can never go any more.
    function test_stopped() public {
        (Whole.Call[] memory c,) = coins(L, 0, 5);
        Whole.Call[] memory stop = new Whole.Call[](1);
        stop[0] = Whole.Call(address(one), 0, abi.encodeCall(one.take, (address(a), L, 0, keccak256("stop"), until)));
        a.run(stop); fails(c); assertEq(t.balanceOf(to), 0);
    }

    function test_ethAndWhatFails() public {
        (Whole.Call[] memory c,) = batch(L, 0, Whole.Call(to, 3, ""));
        (Whole.Call[] memory tooMuch,) = batch(L, 0, Whole.Call(to, 2 ether, ""));
        fails(tooMuch); assertEq(last(), 0);
        a.run(c); fails(c); assertEq(to.balance, 3);
    }

    function test_anotherAccountOrCommunity() public {
        (Whole.Call[] memory c,) = coins(L, 0, 5);
        Whole b = new Whole(); t.mint(address(b), 100);
        vm.expectRevert("whole batch"); b.run(c); assertEq(t.balanceOf(to), 0);
        vm.expectRevert(OneAtATime.NotNow.selector); one.take(address(a), L, 0, "x", until);
        (Whole.Call[] memory d,) = coins(keccak256("other"), 0, 1);
        a.run(d); a.run(c); assertEq(t.balanceOf(to), 6);
        vm.prank(address(a)); vm.expectRevert(OneAtATime.NotNow.selector); one.take(address(a), "new", 0, 0, until);
    }

    /// After its time it can never go, and another one may take its place.
    function test_tooLate() public {
        (Whole.Call[] memory c,) = coins(L, 0, 5); uint256 s = vm.snapshotState();
        vm.warp(until); a.run(c); vm.revertToState(s);
        vm.warp(until + 1); fails(c); assertEq(last(), 0);
        until = block.timestamp + 120; (Whole.Call[] memory d,) = coins(L, 0, 7);
        a.run(d); fails(c); assertEq(t.balanceOf(to), 7);
    }

    /// A first call that fails stops the later ones, a last one undoes the earlier.
    function test_whole() public {
        (Whole.Call[] memory c, bytes32 w) = coins(L, 0, 5); a.run(c);
        fails(c); assertEq(t.balanceOf(to), 5);
        (Whole.Call[] memory d,) = coins(L, w, 1000); fails(d); assertEq(last(), w);
    }

    /// A later payment does not hide an earlier one, and none can go a second time.
    function test_eachByItself() public {
        (Whole.Call[] memory five, bytes32 w) = coins(L, 0, 5); (Whole.Call[] memory rival, bytes32 r) = coins(L, 0, 6); a.run(five);
        vm.roll(block.number + 3); (Whole.Call[] memory seven, bytes32 x) = coins(L, w, 7); a.run(seven); fails(rival);
        (bytes32 l, uint256 lastAt, uint256 at, uint256 number, uint256 time) = one.look(address(a), L, w);
        assertEq(l, x); assertEq(lastAt, block.number); assertEq(at, block.number - 3); assertEq(number, block.number); assertEq(time, block.timestamp);
        (,, at,,) = one.look(address(a), L, r); assertEq(at, 0);
        vm.prank(address(a)); vm.expectRevert(OneAtATime.NotNow.selector); one.take(address(a), L, x, w, until);
        vm.prank(address(a)); vm.expectRevert(OneAtATime.NotNow.selector); one.take(address(a), L, x, x, until);
    }
}
