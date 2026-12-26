// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {IERC20} from "../../../node_modules/@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {CoinStarter} from "../../../contracts/coin/CoinStarter.sol";
import {DailyRewards} from "../../../contracts/coin/DailyRewards.sol";
import {IRealMarket, LOWEST, Trader, WETH} from "./Exchange.sol";
import {EvilCoin, IFlash, Villain, WithAVillain} from "./Villain.sol";

interface IHistory { function increaseObservationCardinalityNext(uint16 n) external; function maxLiquidityPerTick() external view returns (uint128); function ticks(int24 t) external view returns (uint128 gross, int128 net, uint256, uint256, int56, uint160, uint32, bool); }

/// Hostile callers against the exchange's own code: reentry, flash loans, a
/// hostile coin with a real market, money put into the locked place, prices
/// below the start, thousands of small steps, the exchange's owner at half.
contract HostileTest is WithAVillain {
    function test_noDoorOpensWhileAMarketWaits() public {
        uint256 l = _locked(market); uint256 there = coin.balanceOf(address(rewards));
        uint256 got = villain.buy(market, address(villain), 3 ether); assertEq(villain.opened(), 0, "buy");
        villain.sell(market, address(villain), got / 2); assertEq(villain.opened(), 0, "sell");
        villain.lend(market, address(villain), -200_000, 0, 1e18); assertEq(villain.opened(), 0, "lend");
        villain.leave(market, -200_000, 0, 1e18);
        villain.flash(market, address(villain), coin.balanceOf(address(market)) / 2, _weth(address(market))); assertEq(villain.opened(), 0, "flash");
        assertGt(villain.tries(), 20); assertEq(_locked(market), l); assertGe(coin.balanceOf(address(rewards)), there); _empty();
        // Borrowed straight into the launch contract, it cannot be got back out:
        // whoever does it pays from their own pocket or not at all.
        Villain poor = new Villain(starter); vm.expectRevert(); poor.flash(market, address(starter), 1e18, 0); _empty();
    }

    function test_hostileCoinWithARealMarket() public {
        EvilCoin evil; do { evil = new EvilCoin(starter); } while (address(evil) >= WETH);
        IRealMarket bad = IRealMarket(factory.createPool(address(evil), WETH, 10_000)); bad.initialize(2 ** 96);
        evil.transfer(address(villain), 1e27);
        // Somebody left money in the launch contract by mistake: still nobody gets it.
        IERC20(WETH).transfer(address(starter), 1 ether); deal(address(coin), address(starter), 7e18);
        evil.arm(address(coin), rewards);
        villain.lend(bad, address(villain), -200, 200, 1e20); villain.lend(bad, address(starter), -200, 200, 1e18);
        villain.buy(bad, address(villain), 0.1 ether); villain.sell(bad, address(villain), 0.1 ether);
        villain.flash(bad, address(villain), 1e17, 1e17); villain.flash(bad, address(starter), 0, 0);
        assertGt(evil.tries(), 10); assertEq(evil.opened(), 0); assertEq(villain.opened(), 0);
        assertEq(_weth(address(starter)), 1 ether); assertEq(coin.balanceOf(address(starter)), 7e18);
        // Nor does the next launch pick it up.
        (IERC20 c2,, IRealMarket m2,) = _start(owner, 1 ether, "two");
        assertEq(_weth(address(m2)), 1 ether); assertEq(_weth(address(starter)), 1 ether); assertEq(c2.balanceOf(address(starter)), 0);
    }

    /// Anyone may put money into the locked place. It becomes a gift: it cannot
    /// come back, and its fees go to the rewards as well.
    function test_liquidityPutIntoTheLockedPlaceStaysThere() public {
        villain.setReenter(false); villain.buy(market, address(villain), 1 ether);
        uint128 l = _locked(market); villain.lend(market, address(starter), START, END, l / 10); assertEq(_locked(market), l + l / 10);
        vm.expectRevert(); villain.leave(market, START, END, 1);
        starter.collect(rewards); assertEq(_locked(market), l + l / 10);
        uint256 e = _weth(address(rewards)); villain.buy(market, address(villain), 1 ether); starter.collect(rewards);
        assertApproxEqRel(_weth(address(rewards)) - e, 0.01 ether, 1e9); _empty();
    }

    /// The owner takes everything back and sells it, again and again with the
    /// fees, down to the last crumbs.
    function test_theLastCrumbsPushThePriceBelowTheStart() public {
        Trader t = _trader(0); uint256 rounds;
        for (uint256 i; i < 40; i++) {
            starter.collect(rewards); uint256 there = coin.balanceOf(address(rewards));
            if (there > 0) { vm.prank(owner); rewards.takeBack(coin, address(t), there); }
            uint256 has = coin.balanceOf(address(t)); if (has == 0) break;
            if (_price(market) == LOWEST) break;
            t.sell(market, has); rounds++;
        }
        emit log_named_uint("rounds", rounds); emit log_named_uint("price", _price(market)); emit log_named_int("tick", _tick(market)); emit log_named_uint("coins still outside", 1e27 - coin.balanceOf(address(market)));
        // Whatever the price is now, the market goes on as on the first day.
        vm.deal(member, 1 ether); uint256 g = gasleft();
        vm.prank(member); uint256 got = starter.add{value: 0.032 ether}(rewards, 0); emit log_named_uint("gas of adding", g - gasleft());
        assertApproxEqRel(got, bought, 1e12); starter.collect(rewards); _empty(); assertEq(_locked(market), ALL_COINS);
        uint256 all = coin.balanceOf(address(rewards)); vm.prank(owner); rewards.takeBack(coin, address(t), all);
        (uint256 eth, uint256 sold) = t.sell(market, all); assertEq(sold, all); assertGt(eth, 0.032 ether * 97 / 100);
    }

    /// Price pushed to the very bottom (with coins that cannot exist), hostile
    /// money lent below the start and hundreds of steps opened on the way.
    function test_belowTheStartEverythingStillWorks() public {
        villain.setReenter(false);
        deal(address(coin), address(villain), 5e27); IERC20(WETH).transfer(address(villain), 1000 ether);
        for (int24 i; i < 100; i++) villain.lend(market, address(villain), START - 200 * (i + 1), START - 200 * i, 1e15);
        villain.sell(market, address(villain), 1e27); assertLt(_price(market), START_PRICE); emit log_named_int("tick", _tick(market));
        (uint256 c0, uint256 e0) = starter.collect(rewards); emit log_named_uint("fees coins", c0); emit log_named_uint("fees eth", e0);
        vm.deal(member, 1 ether); uint256 g = gasleft(); vm.prank(member); uint256 got = starter.add{value: 0.032 ether}(rewards, 0); emit log_named_uint("gas of adding", g - gasleft());
        assertGe(got * 1e6 / bought, 999_000); _empty(); assertEq(_locked(market), ALL_COINS);
        (c0, e0) = starter.collect(rewards); assertApproxEqRel(e0, 0.00032 ether, 0.01e18);
    }

    /// Every step between the start and fifty times the price opened by
    /// somebody with next to nothing in it.
    function test_manySmallStepsDoNotStopASale() public {
        villain.setReenter(false); uint256 got = villain.buy(market, address(villain), 4 ether);
        int24 top = _tick(market) / 200 * 200; uint256 n; uint256 paid = gasleft();
        for (int24 t = START; t < top; t += 200) { villain.lend(market, address(villain), t, t + 200, 1e12); n++; }
        paid -= gasleft(); got = coin.balanceOf(address(villain)); uint256 least = _least(market, got); uint256 g = gasleft();
        (uint256 eth, uint256 sold) = villain.sell(market, address(villain), got); g -= gasleft();
        emit log_named_uint("steps", n); emit log_named_uint("gas the villain paid", paid); emit log_named_uint("gas of the sale", g);
        assertEq(sold, got); assertGe(eth, least); assertGt(eth, 3.9 ether);
    }

    function test_theExchangeOwnerAtAHalfShare() public {
        villain.setReenter(false); _halfToTheExchange(market); starter.collect(rewards); uint256 e = _weth(address(rewards));
        uint256 l = _locked(market); uint256 got = villain.buy(market, address(villain), 10 ether); villain.sell(market, address(villain), got);
        (uint256 c1, uint256 e1) = starter.collect(rewards);
        vm.prank(exchangeOwner); (uint128 c2, uint128 e2) = market.collectProtocol(exchangeOwner, type(uint128).max, type(uint128).max);
        assertApproxEqRel(e1, 0.05 ether, 1e9); assertApproxEqRel(e2, 0.05 ether, 1e9); assertApproxEqRel(c1, got / 200, 1e9); assertApproxEqRel(c2, got / 200, 1e9);
        assertEq(_locked(market), l); assertEq(_weth(address(rewards)), e + e1);
        // Taken again and again, the exchange's owner gets nothing more.
        vm.prank(exchangeOwner); (c2, e2) = market.collectProtocol(exchangeOwner, type(uint128).max, type(uint128).max); assertLe(uint256(c2) + e2, 0);
        // All coins come back in and all money goes out but for the fees.
        uint256 rest = coin.balanceOf(address(rewards)); vm.prank(owner); rewards.takeBack(coin, address(villain), rest);
        uint256 bal = coin.balanceOf(address(villain)); (, uint256 sold) = villain.sell(market, address(villain), bal); assertEq(sold, bal);
    }

    /// The same attempt number for a second community, and somebody else using
    /// the owner's number and names first.
    function test_theSameNumberTwice() public {
        CoinStarter.Start memory a = _args("two"); vm.deal(member, 10 ether);
        a.owner = member; vm.prank(member); (address theirs,,) = starter.start{value: 1 ether}(a); a.owner = owner;
        vm.startPrank(owner); (address first, DailyRewards r1, uint256 n1) = starter.start{value: 0.032 ether}(a);
        a.community = "three"; (address second, DailyRewards r2, uint256 n2) = starter.start{value: 0.032 ether}(a); vm.stopPrank();
        assertTrue(theirs != first && first != second && theirs != second); assertEq(n1, bought); assertEq(n2, bought); assertEq(r1.owner(), owner); assertEq(r2.owner(), owner);
    }

    function test_bothEndsFilledToTheBrim() public {
        villain.setReenter(false); uint256 got = villain.buy(market, address(villain), 2000 ether); emit log_named_int("tick after 2,000 ETH", _tick(market));
        uint128 most = IHistory(address(market)).maxLiquidityPerTick(); (uint128 top,,,,,,,) = IHistory(address(market)).ticks(END);
        uint256 c0 = coin.balanceOf(address(villain)); uint256 e0 = _weth(address(villain));
        villain.lend(market, address(villain), END - 200, END, most - top); villain.lend(market, address(villain), -887_200, -887_000, most);
        emit log_named_uint("coins it takes, of 1e18", c0 - coin.balanceOf(address(villain))); emit log_named_uint("wei it takes", e0 - _weth(address(villain)));
        // Nobody can add to our last step any more, not even as a gift; that is all.
        vm.expectRevert(bytes("LO")); villain.lend(market, address(starter), START, END, 1);
        starter.collect(rewards); vm.deal(member, 5 ether); vm.prank(member); assertGt(starter.add{value: 1 ether}(rewards, 0), 0);
        got = coin.balanceOf(address(villain)); uint256 least = _least(market, got); (uint256 eth, uint256 sold) = villain.sell(market, address(villain), got); assertEq(sold, got); assertGe(eth, least); assertGt(eth, 1900 ether);
        starter.collect(rewards); _empty(); assertEq(_locked(market), ALL_COINS);
    }

    function test_aLongHistoryDoesNotStopATrade() public {
        villain.setReenter(false); IHistory(address(market)).increaseObservationCardinalityNext(3000);
        for (uint256 i; i < 30; i++) { skip(1); uint256 g = gasleft(); uint256 got = villain.buy(market, address(villain), 0.1 ether); (, uint256 sold) = villain.sell(market, address(villain), got); g -= gasleft(); assertEq(sold, got); assertLt(g, 600_000); }
    }

    /// A market whose coin is the launch contract itself: the exchange then
    /// calls it for balances and transfers, and it answers neither.
    function test_theLaunchContractAsACoin() public {
        IRealMarket odd = IRealMarket(factory.createPool(address(starter), WETH, 10_000)); odd.initialize(2 ** 96);
        vm.expectRevert(); villain.lend(odd, address(villain), -200, 200, 1e18);
        vm.expectRevert(); villain.lend(odd, address(villain), 200, 400, 1e18);
        villain.setReenter(false); villain.lend(odd, address(villain), -400, -200, 1e18);
        vm.expectRevert(); IFlash(address(odd)).flash(address(villain), 0, 1, abi.encode(0, 1));
        _empty();
    }

    /// The price stands below the start with nothing lent there: the one state
    /// in which there is no money on the table at all.
    function test_belowTheStartNobodyIsTrapped() public {
        villain.setReenter(false); deal(address(coin), address(villain), 2e27); villain.sell(market, address(villain), 1e27); assertLt(_price(market), START_PRICE);
        // Somebody opens a tiny range right there and buys the way up for nothing.
        villain.lend(market, address(villain), -887_200, -887_000, 1e6);
        uint256 e = _weth(address(villain)); uint256 got = villain.buy(market, address(villain), 0.032 ether); assertEq(e - _weth(address(villain)), 0.032 ether);
        assertGe(got * 1e6 / bought, 999_999); assertGe(_price(market), START_PRICE);
        starter.collect(rewards); _empty(); assertEq(_locked(market), ALL_COINS);
    }
}
