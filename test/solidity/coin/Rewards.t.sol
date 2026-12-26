// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Test} from "../../../node_modules/forge-std/src/Test.sol";
import {IERC20} from "../../../node_modules/@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Ownable} from "../../../node_modules/@openzeppelin/contracts/access/Ownable.sol";
import {ECDSA} from "../../../node_modules/@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {Coin} from "../../../contracts/coin/Coin.sol";
import {DailyRewards} from "../../../contracts/coin/DailyRewards.sol";

contract RewardsTest is Test {
    DailyRewards rewards;
    Coin coin;
    address owner = makeAddr("owner");
    address member = makeAddr("member");
    address signer;
    uint256 key;

    function setUp() public {
        vm.warp(1_800_000_000);
        (signer, key) = makeAddrAndKey("server");
        coin = new Coin("Harbor Lights", "HARBOR");
        rewards = new DailyRewards(owner, signer, 10_000e18, coin);
        coin.transfer(address(rewards), 970_000e18);
    }

    function _sign(uint256 k, bytes32 id, address to, uint256 amount) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(k, rewards.sendHash(id, to, amount));
        return abi.encodePacked(r, s, v);
    }

    function _sent(bytes32 id) internal view returns (bool) { (address to,) = rewards.paid(id); return to != address(0); }

    function test_sendsOnceAndExactly() public {
        bytes memory good = _sign(key, "a", member, 1000e18);
        rewards.send("a", member, 1000e18, good);
        assertEq(coin.balanceOf(member), 1000e18);
        vm.expectRevert(DailyRewards.AlreadySent.selector);
        rewards.send("a", member, 1000e18, good);
        bytes memory other = _sign(key, "a", owner, 5e18);
        vm.expectRevert(DailyRewards.AlreadySent.selector);
        rewards.send("a", owner, 5e18, other);
        rewards.send("b", member, 1000e18, _sign(key, "b", member, 1000e18));
        assertEq(coin.balanceOf(member), 2000e18);
    }

    function test_recordsWhoGotHowMuch() public {
        rewards.send("a", member, 7e18, _sign(key, "a", member, 7e18));
        (address to, uint96 amount) = rewards.paid("a");
        assertEq(to, member); assertEq(amount, 7e18);
        bytes memory none = _sign(key, "b", member, 0);
        vm.expectRevert(DailyRewards.AmountInvalid.selector);
        rewards.send("b", member, 0, none);
        bytes memory nobody = _sign(key, "b", address(0), 1);
        vm.expectRevert(DailyRewards.ZeroAddress.selector);
        rewards.send("b", address(0), 1, nobody);
        uint256 huge = uint256(type(uint96).max) + 1;
        bytes memory tooBig = _sign(key, "b", member, huge);
        vm.expectRevert(DailyRewards.AmountInvalid.selector);
        rewards.send("b", member, huge, tooBig);
    }

    function test_saysWhatIsLeftToday() public {
        assertEq(rewards.leftToday(), 10_000e18);
        rewards.send("a", member, 4_000e18, _sign(key, "a", member, 4_000e18));
        assertEq(rewards.leftToday(), 6_000e18);
        vm.startPrank(owner);
        rewards.setDailyCeiling(3_000e18); assertEq(rewards.leftToday(), 0);
        rewards.setDailyCeiling(10_000e18); rewards.setPaused(true); assertEq(rewards.leftToday(), 0);
        rewards.setPaused(false); skip(1 days); assertEq(rewards.leftToday(), 10_000e18);
    }

    function test_looksAtOneMoment() public {
        rewards.send("a", member, 7e18, _sign(key, "a", member, 7e18));
        bytes32[] memory ids = new bytes32[](2); (ids[0], ids[1]) = ("b", "a");
        (uint256 there, DailyRewards.Paid[] memory was) = rewards.look(member, ids);
        assertEq(there, 7e18); assertEq(was[0].to, address(0)); assertEq(was[1].to, member); assertEq(was[1].amount, 7e18);
    }

    function test_raisesTheCeilingFromWhereItIs() public {
        vm.startPrank(owner);
        rewards.raiseDailyCeiling(5e18); rewards.raiseDailyCeiling(5e18);
        assertEq(rewards.dailyCeiling(), 10_010e18);
        rewards.setDailyCeiling(1e18); rewards.raiseDailyCeiling(5e18);
        assertEq(rewards.dailyCeiling(), 6e18);
    }

    function test_refusesForgeries() public {
        (, uint256 other) = makeAddrAndKey("other");
        bytes memory forged = _sign(other, "a", member, 1000e18);
        bytes memory good = _sign(key, "a", member, 1000e18);
        vm.expectRevert(DailyRewards.WrongSignature.selector);
        rewards.send("a", member, 1000e18, forged);
        vm.expectRevert(DailyRewards.WrongSignature.selector);
        rewards.send("a", member, 1001e18, good);
        vm.expectRevert(DailyRewards.WrongSignature.selector);
        rewards.send("a", owner, 1000e18, good);
        vm.expectRevert(DailyRewards.WrongSignature.selector);
        rewards.send("b", member, 1000e18, good);
        vm.expectRevert(abi.encodeWithSelector(ECDSA.ECDSAInvalidSignatureLength.selector, 0));
        rewards.send("a", member, 1000e18, "");
        assertEq(coin.balanceOf(member), 0);
    }

    function test_aSignatureIsForOneCommunityOnly() public {
        DailyRewards second = new DailyRewards(owner, signer, 10_000e18, coin);
        coin.transfer(address(second), 970_000e18);
        bytes memory good = _sign(key, "a", member, 1000e18);
        vm.expectRevert(DailyRewards.WrongSignature.selector);
        second.send("a", member, 1000e18, good);
    }

    function test_ceilingHoldsAndTheSendWorksTheNextDay() public {
        rewards.send("a", member, 9_000e18, _sign(key, "a", member, 9_000e18));
        bytes memory b = _sign(key, "b", member, 1_001e18);
        vm.expectRevert(DailyRewards.OverTodaysCeiling.selector);
        rewards.send("b", member, 1_001e18, b);
        rewards.send("c", member, 1_000e18, _sign(key, "c", member, 1_000e18));
        skip(1 days);
        rewards.send("b", member, 1_001e18, b);
        assertEq(coin.balanceOf(member), 11_001e18);
    }

    function test_ownerStopsAStolenKey() public {
        rewards.send("a", member, 10_000e18, _sign(key, "a", member, 10_000e18));
        bytes memory stolen = _sign(key, "b", member, 10_000e18);
        vm.startPrank(owner);
        rewards.setPaused(true);
        skip(1 days);
        vm.expectRevert(DailyRewards.IsPaused.selector);
        rewards.send("b", member, 10_000e18, stolen);
        rewards.setSigner(makeAddr("new server"));
        rewards.setPaused(false);
        vm.expectRevert(DailyRewards.WrongSignature.selector);
        rewards.send("b", member, 10_000e18, stolen);
        assertEq(coin.balanceOf(member), 10_000e18);
    }

    function test_aSendThatCannotBePaidStaysOpen() public {
        vm.prank(owner);
        rewards.setDailyCeiling(type(uint256).max);
        bytes memory good = _sign(key, "a", member, 970_001e18);
        vm.expectRevert();
        rewards.send("a", member, 970_001e18, good);
        assertFalse(_sent("a"));
        coin.transfer(address(rewards), 1e18);
        rewards.send("a", member, 970_001e18, good);
    }

    function test_onlyTheOwnerDecides() public {
        bytes memory no = abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, member);
        vm.startPrank(member);
        vm.expectRevert(no); rewards.setSigner(member);
        vm.expectRevert(no); rewards.setDailyCeiling(1);
        vm.expectRevert(no); rewards.raiseDailyCeiling(1);
        vm.expectRevert(no); rewards.setPaused(true);
        vm.expectRevert(no); rewards.takeBack(coin, member, 1);
        vm.stopPrank();
        vm.startPrank(owner);
        vm.expectRevert(DailyRewards.CannotRenounce.selector); rewards.renounceOwnership();
        vm.expectRevert(DailyRewards.ZeroAddress.selector); rewards.setSigner(address(0));
        vm.expectRevert(DailyRewards.ZeroAddress.selector); rewards.takeBack(coin, address(0), 1);
        rewards.takeBack(coin, owner, 970_000e18);
        assertEq(coin.balanceOf(owner), 970_000e18);
    }

    /// Whatever is signed and whenever it is sent, no day exceeds the ceiling
    /// and every coin that left belongs to a send marked as done.
    function testFuzz_limits(uint96[12] calldata amounts, uint32[12] calldata waits, uint8[12] calldata ids) public {
        uint256 day = block.timestamp / 1 days; uint256 dayStart; uint256 total;
        for (uint256 i; i < 12; i++) {
            skip(waits[i] % 2 days);
            if (block.timestamp / 1 days != day) (day, dayStart) = (block.timestamp / 1 days, coin.balanceOf(member));
            uint256 amount = uint256(amounts[i]) % 12_000e18;
            bytes32 id = bytes32(uint256(ids[i] % 6));
            bool before = _sent(id);
            try rewards.send(id, member, amount, _sign(key, id, member, amount)) { assertFalse(before); total += amount; } catch {}
            assertEq(coin.balanceOf(member), total);
            assertLe(total - dayStart, 10_000e18);
        }
    }
}
