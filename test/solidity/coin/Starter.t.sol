// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {ERC20} from "../../../node_modules/@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "../../../node_modules/@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Ownable} from "../../../node_modules/@openzeppelin/contracts/access/Ownable.sol";
import {CoinStarter} from "../../../contracts/coin/CoinStarter.sol";
import {DailyRewards} from "../../../contracts/coin/DailyRewards.sol";
import {IMarket} from "../../../contracts/coin/Exchange.sol";
import {IRealMarket, OnTheExchange, Trader, WETH} from "./Exchange.sol";

/// Pretends to be a market and asks for money.
contract Pretender {
    address public token0;
    constructor(address coin) { token0 = coin; }
    function askForEth(CoinStarter s, int256 a) external { s.uniswapV3SwapCallback(0, a, ""); }
    function askForCoins(CoinStarter s, uint256 a) external { s.uniswapV3MintCallback(a, 0, ""); }
}

contract StarterTest is OnTheExchange {
    int24 constant START = -212_200;
    int24 constant END = 887_200;
    uint256 constant ALL = 1_000_000_000e18;
    IERC20 coin;
    DailyRewards rewards;
    IRealMarket market;
    uint256 bought;

    function setUp() public override {
        super.setUp();
        (coin, rewards, market, bought) = _start(owner, 0.032 ether, "one");
    }

    function _locked(IRealMarket m) internal view returns (uint128 liquidity) { (liquidity,,,,) = m.positions(keccak256(abi.encodePacked(address(starter), START, END))); }
    function _price(IRealMarket m) internal view returns (uint160 p) { (p,,,,,,) = m.slot0(); }
    function _held(address who) internal view returns (uint256) { return coin.balanceOf(who); }
    function _starterIsEmpty(IERC20 c) internal view returns (bool) { return c.balanceOf(address(starter)) + IERC20(WETH).balanceOf(address(starter)) + address(starter).balance == 0; }

    function test_oneTransactionMakesEverything() public view {
        assertEq(ERC20(address(coin)).name(), "Harbor Lights"); assertEq(ERC20(address(coin)).symbol(), "HARBOR"); assertEq(coin.totalSupply(), ALL);
        assertEq(rewards.owner(), owner); assertEq(rewards.signer(), signer); assertEq(address(rewards.coin()), address(coin));
        assertEq(rewards.dailyCeiling(), bought / 20);
        (DailyRewards kept, bytes32 attempt) = starter.started(owner, "one");
        assertEq(address(kept), address(rewards)); assertEq(attempt, _args("one").attempt);
        assertEq(address(market), factory.getPool(address(coin), WETH, 10_000));
        assertEq(IERC20(WETH).balanceOf(address(market)), 0.032 ether);
        // All coins are in the market or in the rewards, none anywhere else.
        assertEq(_held(address(market)) + _held(address(rewards)), ALL);
        assertGe(_held(address(rewards)), bought);
        assertTrue(_starterIsEmpty(coin));
    }

    function test_theWholeSupplyIsLockedAtTheStartingPrice() public {
        vm.deal(member, 2);
        (IERC20 c, DailyRewards r, IRealMarket m, uint256 coins) = _start(member, 2, "one");
        (uint160 price, int24 tick,,,,,) = m.slot0();
        // The smallest payment there is moves the price by about a billionth of a billionth.
        assertEq(tick, START); assertApproxEqRel(price, 1_955_444_564_942_424_144_232_959, 10);
        assertLt(c.balanceOf(address(r)) - coins, 1e5); // crumbs, of 1e18 a coin
        assertGt(_locked(m), 0);
        assertEq(_locked(m), _locked(market));
    }

    /// 50 dollars at 1,560 an ETH. Coins out = all * paid / (0.609 + paid).
    function test_theSameEthAlwaysBuysTheSame() public {
        assertApproxEqRel(bought, 49_450_000e18, 0.001e18);
        uint256 paid = 0.032 ether * 99 / 100; uint256 start = uint256(1_955_444_564_942_424_144_232_959) ** 2 / 2 ** 96 * 1e27 / 2 ** 96;
        assertApproxEqRel(bought, ALL * paid / (start + paid), 1e9);
        skip(9 days);
        vm.deal(member, 1 ether);
        (,,, uint256 again) = _start(member, 0.032 ether, "two");
        assertEq(again, bought);
    }

    function test_nothingIsLeftBehindWhenAStepFails() public {
        uint256 had = owner.balance;
        vm.mockCallRevert(WETH, abi.encodeWithSelector(IERC20.transfer.selector), "no");
        vm.prank(owner); vm.expectRevert(bytes("no")); starter.start{value: 1 ether}(_args("two"));
        vm.clearMockedCalls();
        assertEq(owner.balance, had); assertEq(_started(owner, "two"), address(0));
        _start(owner, 1 ether, "two");
    }

    function test_oneLaunchPerCommunity() public {
        CoinStarter.Start memory again = _args("one"); again.attempt = "another tab"; again.name = "Other";
        vm.prank(owner); vm.expectRevert(CoinStarter.AlreadyStarted.selector); starter.start{value: 1 ether}(again);
        // Somebody else with the same names is somebody else's coin.
        vm.deal(member, 1 ether);
        (IERC20 other, DailyRewards r,,) = _start(member, 1 ether, "one");
        assertTrue(other != coin); assertEq(r.owner(), member); assertEq(_started(owner, "one"), address(rewards));
    }

    /// The same person's other account, for example: it would pay, and the app
    /// would not find the coin.
    function test_onlyTheWalletItWasPreparedFor() public {
        vm.deal(member, 1 ether); vm.prank(member); vm.expectRevert(CoinStarter.WrongWallet.selector); starter.start{value: 1 ether}(_args("two"));
        assertEq(member.balance, 1 ether); assertEq(_started(member, "two"), address(0)); assertEq(_started(owner, "two"), address(0));
        _start(owner, 1 ether, "two");
    }

    /// Whoever opens the market first could set any price. The launch goes on
    /// at another address, however many were spoiled.
    function test_aSpoiledAddressIsPassedOver() public {
        uint256 clean = vm.snapshotState(); address[] memory seen = new address[](12);
        for (uint256 i; i < 12; i++) {
            uint256 before = vm.snapshotState();
            (IERC20 next,, IRealMarket m, uint256 coins) = _start(owner, 0.032 ether, "two");
            assertEq(coins, bought); assertLt(uint160(address(next)), uint160(WETH)); assertEq(_locked(m), _locked(market));
            for (uint256 k; k < i; k++) assertTrue(seen[k] != address(next));
            vm.revertToState(before);
            seen[i] = address(next);
            vm.startPrank(member);
            IMarket bad = IMarket(factory.createPool(address(next), WETH, 10_000));
            if (i % 2 == 0) bad.initialize(2 ** 96);
            vm.stopPrank();
        }
        vm.revertToState(clean);
    }

    function test_refusesAPaymentThatBuysNothing() public {
        vm.startPrank(owner);
        for (uint256 eth; eth < 2; eth++) { // the fee takes the whole of a single one
            vm.expectRevert(CoinStarter.PurchaseFailed.selector); starter.start{value: eth}(_args("two"));
            vm.expectRevert(CoinStarter.PurchaseFailed.selector); starter.add{value: eth}(rewards, 0);
        }
        // Cannot happen in a market of ours: it would have to run out of coins.
        vm.mockCall(address(market), abi.encodeWithSelector(IMarket.swap.selector), abi.encode(-int256(5e18), int256(0.4 ether)));
        vm.expectRevert(CoinStarter.PurchaseFailed.selector); starter.add{value: 1 ether}(rewards, 0);
        vm.clearMockedCalls();
        (bool ok,) = address(starter).call{value: 1}(""); assertFalse(ok);
    }

    function test_addingMore() public {
        uint256 clean = vm.snapshotState(); vm.deal(member, 1 ether);
        vm.prank(member); uint256 coins = starter.add{value: 0.03 ether}(rewards, 0);
        assertEq(rewards.dailyCeiling(), bought / 20); // a gift does not let more out
        vm.revertToState(clean); vm.deal(member, 1 ether); uint256 had = _held(address(rewards));
        vm.startPrank(member);
        vm.expectRevert(abi.encodeWithSelector(CoinStarter.TooFewCoins.selector, coins)); starter.add{value: 0.03 ether}(rewards, coins + 1);
        vm.expectEmit(); emit CoinStarter.Added(member, address(rewards), 0.03 ether, coins);
        assertEq(starter.add{value: 0.03 ether}(rewards, coins), coins);
        assertEq(_held(address(rewards)), had + coins); assertLt(coins, bought); assertTrue(_starterIsEmpty(coin)); assertEq(member.balance, 0.97 ether);
        DailyRewards foreign = new DailyRewards(member, member, 1, coin);
        vm.expectRevert(CoinStarter.NotStartedHere.selector); starter.add{value: 0.03 ether}(foreign, 0);
        vm.expectRevert(CoinStarter.NotStartedHere.selector); starter.collect(foreign);
    }

    function test_tradingFeesGoToTheRewards() public {
        (uint256 c0, uint256 e0) = starter.collect(rewards); // of the owner's own purchase
        assertEq(c0, 0); assertApproxEqAbs(e0, 0.00032 ether, 2);
        Trader t = _trader(2 ether);
        uint256 got = t.buy(market, 1 ether); t.sell(market, got / 2);
        uint256 had = _held(address(rewards)); uint128 locked = _locked(market);
        vm.prank(member);
        (uint256 coins, uint256 eth) = starter.collect(rewards);
        assertApproxEqRel(coins, got / 200, 1e9); assertApproxEqRel(eth, 0.01 ether, 1e9);
        assertEq(_held(address(rewards)), had + coins); assertEq(IERC20(WETH).balanceOf(address(rewards)), e0 + eth);
        assertEq(_held(member) + IERC20(WETH).balanceOf(member), 0); assertTrue(_starterIsEmpty(coin)); assertEq(_locked(market), locked);
        (coins, eth) = starter.collect(rewards); assertEq(coins + eth, 0);
        bytes memory no = abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, member);
        vm.prank(member); vm.expectRevert(no); rewards.takeBack(IERC20(WETH), member, e0);
        vm.prank(owner); rewards.takeBack(IERC20(WETH), owner, e0); assertEq(IERC20(WETH).balanceOf(owner), e0);
    }

    /// Neither the community's owner, its server, the launch contract's maker
    /// nor the exchange's owner gets at the locked money.
    function test_nobodyTakesTheMarketAway() public {
        address[5] memory all = [owner, signer, member, exchangeOwner, address(this)]; uint128 locked = _locked(market);
        for (uint256 i; i < 5; i++) {
            vm.startPrank(all[i]);
            vm.expectRevert(); market.burn(START, END, 1);
            (uint128 a, uint128 b) = market.collect(all[i], START, END, type(uint128).max, type(uint128).max); assertEq(uint256(a) + b, 0);
            vm.stopPrank();
        }
        vm.prank(exchangeOwner); market.setFeeProtocol(4, 4);
        Trader t = _trader(1 ether); t.buy(market, 1 ether);
        vm.prank(exchangeOwner); (, uint128 share) = market.collectProtocol(exchangeOwner, type(uint128).max, type(uint128).max);
        (, uint256 fees) = starter.collect(rewards);
        assertApproxEqRel(share, 0.0025 ether, 1e9); assertApproxEqRel(fees, 0.0075 ether + 0.00032 ether, 1e9);
        assertEq(_locked(market), locked); assertGe(IERC20(WETH).balanceOf(address(market)), 1.032 ether - share - fees);
    }

    /// Money that strangers put into a locked market is locked as well, and what
    /// they give to its lenders goes to the rewards like any fee.
    function test_giftsStayInTheMarketOrReachTheRewards() public {
        starter.collect(rewards); uint128 locked = _locked(market); Trader t = _trader(3 ether);
        t.buy(market, 1 ether); starter.collect(rewards);
        uint256 inside = IERC20(WETH).balanceOf(address(market));
        t.lendFor(market, address(starter), START, END, locked / 10);
        assertEq(_locked(market), locked + locked / 10); assertGt(IERC20(WETH).balanceOf(address(market)), inside);
        (uint256 coins, uint256 eth) = starter.collect(rewards); assertEq(coins + eth, 0);
        vm.expectRevert(); t.leave(market, START, END, 1);
        t.give(market, 0.5 ether); (coins, eth) = starter.collect(rewards);
        assertEq(coins, 0); assertApproxEqAbs(eth, 0.5 ether, 10); assertEq(_locked(market), locked + locked / 10);
    }

    /// Money sent ahead to where the coin and its market will be changes nothing.
    function test_moneySentAheadChangesNothing() public {
        uint256 clean = vm.snapshotState();
        (IERC20 c, DailyRewards r, IRealMarket m, uint256 coins) = _start(owner, 0.032 ether, "two");
        vm.revertToState(clean);
        address[4] memory all = [address(c), address(m), address(r), address(starter)];
        for (uint256 i; i < 4; i++) { deal(WETH, all[i], 1 ether); vm.deal(all[i], 1 ether); }
        (IERC20 c2,, IRealMarket m2, uint256 coins2) = _start(owner, 0.032 ether, "two");
        assertEq(address(c2), address(c)); assertEq(address(m2), address(m)); assertEq(coins2, coins); assertEq(_locked(m2), _locked(market));
        assertEq(IERC20(WETH).balanceOf(address(starter)), 1 ether); assertEq(c2.balanceOf(address(starter)), 0);
    }

    function test_onlyRealMarketsMayAsk() public {
        // Even if somebody sent the launch contract something by mistake.
        deal(address(coin), address(starter), 5e18); vm.deal(address(starter), 1 ether); vm.prank(address(starter)); (bool ok,) = WETH.call{value: 1 ether}(abi.encodeWithSignature("deposit()")); assertTrue(ok);
        Pretender p = new Pretender(address(coin));
        vm.expectRevert(CoinStarter.NotAMarket.selector); p.askForEth(starter, 1 ether);
        vm.expectRevert(CoinStarter.NotAMarket.selector); p.askForCoins(starter, 5e18);
        p = new Pretender(address(p));
        vm.expectRevert(CoinStarter.NotAMarket.selector); p.askForEth(starter, 1 ether);
        vm.expectRevert(); starter.uniswapV3SwapCallback(0, 1 ether, "");
        assertEq(_held(address(starter)), 5e18); assertEq(IERC20(WETH).balanceOf(address(starter)), 1 ether);
    }

    /// The owner's money is not lost in the market: taken back at once and sold,
    /// the coins bring all of it but for the two trading fees.
    function test_sellingEverythingReturnsToTheStart() public {
        uint256 had = _held(address(rewards)); Trader t = _trader(0);
        vm.prank(owner); rewards.takeBack(coin, address(t), had);
        (uint256 eth, uint256 sold) = t.sell(market, had);
        assertEq(sold, had); assertGt(eth, 0.032 ether * 98 / 100); assertLt(eth, 0.032 ether); assertGe(_price(market), 1_955_444_564_942_424_144_232_959);
    }

    /// Whatever people buy, sell, lend and collect in between, the market keeps
    /// what is locked and takes every coin back. It stays above its start as long
    /// as the crumbs of the launch are not sold too.
    function testFuzz_everybodyCanAlwaysSell(uint256 seed) public {
        Trader[3] memory t = [_trader(50 ether), _trader(5 ether), _trader(0.5 ether)]; uint128 locked = _locked(market);
        int24 low; uint128 lent;
        for (uint256 i; i < 24; i++) {
            seed = uint256(keccak256(abi.encode(seed))); Trader who = t[seed % 3]; uint256 what = (seed >> 8) % 9; uint256 part = (seed >> 16) % 1000 + 1;
            uint256 eth = IERC20(WETH).balanceOf(address(who)) * part / 1000; uint256 coins = _held(address(who)) * part / 1000;
            if (what < 3 && eth > 0) who.buy(market, eth);
            else if (what < 6 && coins > 0) { (, uint256 sold) = who.sell(market, coins); assertEq(sold, coins); }
            else if (what == 6) starter.collect(rewards);
            else if (what == 8) { vm.prank(exchangeOwner); market.setFeeProtocol(seed & 1 << 40 == 0 ? 0 : 4, seed & 1 << 41 == 0 ? 0 : 4); }
            else if (lent == 0) { (, int24 tick,,,,,) = market.slot0(); low = tick / 200 * 200 - (seed & 1 << 42 == 0 ? int24(2000) : int24(9000)); lent = uint128(locked / 1000 * part); try t[0].lend(market, low, low + 4000, lent) {} catch { lent = 0; } }
            else { t[0].leave(market, low, low + 4000, lent); lent = 0; }
            assertEq(_locked(market), locked); assertGe(_price(market), 1_955_444_564_942_424_144_232_959); assertTrue(_starterIsEmpty(coin));
        }
        if (lent > 0) t[0].leave(market, low, low + 4000, lent);
        starter.collect(rewards);
        uint256 rest = _held(address(rewards)); vm.prank(owner); rewards.takeBack(coin, address(t[1]), rest);
        for (uint256 i; i < 3; i++) { uint256 has = _held(address(t[i])); if (has > 0) { (, uint256 sold) = t[i].sell(market, has); assertEq(sold, has); } }
        assertGe(_price(market), 1_955_444_564_942_424_144_232_959); assertEq(_locked(market), locked);
    }
}
