// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {ERC20} from "../../../node_modules/@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "../../../node_modules/@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {CoinStarter} from "../../../contracts/coin/CoinStarter.sol";
import {DailyRewards} from "../../../contracts/coin/DailyRewards.sol";
import {IMarket, IWETH} from "../../../contracts/coin/Exchange.sol";
import {HIGHEST, IRealMarket, OnTheExchange, Trader, WETH} from "./Exchange.sol";

contract Plain is ERC20("Plain", "P") { constructor() { _mint(msg.sender, 1e40); } }

/// The numbers of a launch against the exchange's own code, and the smallest
/// and largest payments there can be.
contract NumbersTest is OnTheExchange {
    uint160 constant START_PRICE = 1_955_444_564_942_424_144_232_959;
    uint128 constant ALL_COINS = 24_681_180_313_759_813_071_903;
    int24 constant START = -212_200;
    int24 constant END = 887_200;
    uint256 asked; uint256 askedEth;

    function uniswapV3MintCallback(uint256 c, uint256 e, bytes calldata) external {
        (asked, askedEth) = (c, e);
        IERC20(IMarket(msg.sender).token0()).transfer(msg.sender, c);
        if (e > 0) IERC20(WETH).transfer(msg.sender, e);
    }

    function _plain() internal returns (address p) { do { p = address(new Plain()); } while (p >= WETH); }

    function test_startPriceIsExactlyTheStartTick() public {
        IRealMarket a = IRealMarket(factory.createPool(_plain(), WETH, 10_000)); a.initialize(START_PRICE);
        IRealMarket b = IRealMarket(factory.createPool(_plain(), WETH, 10_000)); b.initialize(START_PRICE - 1);
        (, int24 ta,,,,,) = a.slot0(); (, int24 tb,,,,,) = b.slot0();
        assertEq(ta, START); assertEq(tb, START - 1);
    }

    function test_allCoinsIsTheMostThatFits() public {
        IRealMarket a = IRealMarket(factory.createPool(_plain(), WETH, 10_000)); a.initialize(START_PRICE);
        a.mint(address(this), START, END, ALL_COINS, "");
        emit log_named_uint("coins asked", asked); assertEq(askedEth, 0);
        assertLe(asked, 1e27); assertLt(1e27 - asked, 1e4);
        IRealMarket b = IRealMarket(factory.createPool(_plain(), WETH, 10_000)); b.initialize(START_PRICE);
        b.mint(address(this), START, END, ALL_COINS + 1, "");
        assertGt(asked, 1e27); assertEq(askedEth, 0);
        // Nothing lies above the range, and the limit is the last one allowed.
        vm.expectRevert(bytes("TUM")); b.mint(address(this), START, END + 200, 1, "");
        vm.expectRevert(bytes("SPL")); b.swap(address(this), false, 1, HIGHEST + 1, "");
    }

    /// From a few billionths of a billionth up to more ETH than exists.
    function testFuzz_everyPaymentIsSpentWhole(uint256 wei_) public {
        wei_ = bound(wei_, 2, 1e40); vm.deal(member, wei_);
        (IERC20 c, DailyRewards r, IRealMarket m, uint256 coins) = _start(member, wei_, "sum");
        assertGt(coins, 0); assertEq(member.balance, 0);
        assertEq(IERC20(WETH).balanceOf(address(m)), wei_);
        assertEq(IERC20(WETH).balanceOf(address(starter)) + c.balanceOf(address(starter)) + address(starter).balance, 0);
        assertEq(c.balanceOf(address(m)) + c.balanceOf(address(r)), 1e27);
        assertGe(r.dailyCeiling(), coins / 20);
    }

    function testFuzz_addIsSpentWholeToo(uint256 first, uint256 second) public {
        first = bound(first, 2, 1e30); second = bound(second, 1, 1e36); vm.deal(member, first); vm.deal(owner, second);
        (IERC20 c, DailyRewards r, IRealMarket m,) = _start(member, first, "sum");
        vm.prank(owner);
        try starter.add{value: second}(r, 0) returns (uint256 got) { assertGt(got, 0); assertEq(owner.balance, 0); assertEq(IERC20(WETH).balanceOf(address(m)), first + second); }
        catch { assertEq(owner.balance, second); assertEq(IERC20(WETH).balanceOf(address(m)), first); }
        assertEq(IERC20(WETH).balanceOf(address(starter)) + c.balanceOf(address(starter)) + address(starter).balance, 0);
    }

    /// All of the money there will ever be, and then every coin comes back.
    function test_aHugePurchaseCanBeSoldBack() public {
        uint256 huge = 200_000_000 ether; vm.deal(member, huge);
        (IERC20 c, DailyRewards r, IRealMarket m,) = _start(member, huge, "huge");
        Trader t = _trader(0); uint256 had = c.balanceOf(address(r));
        vm.prank(member); r.takeBack(c, address(t), had);
        (uint256 eth, uint256 sold) = t.sell(m, had);
        emit log_named_decimal_uint("back of 200 million ETH", eth, 18); assertEq(sold, had); assertGt(eth, huge * 97 / 100);
    }
}
