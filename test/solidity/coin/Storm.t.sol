// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {IERC20} from "../../../node_modules/@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {DailyRewards} from "../../../contracts/coin/DailyRewards.sol";
import {IRealMarket, WETH} from "./Exchange.sol";
import {Villain, WithAVillain} from "./Villain.sol";

/// Long random runs over three markets at once, with reentry, gifts, loans in
/// any range, the exchange's owner changing and taking their share. After every
/// step the locked part, the launch contract and the price are checked; at the
/// end everybody sells and must be paid at least what the locked part owes.
contract StormTest is WithAVillain {
    struct M { IERC20 coin; DailyRewards rewards; IRealMarket market; address owner; uint128 locked; }
    struct Loan { uint8 m; uint8 who; int24 a; int24 b; uint128 l; }
    M[3] ms; Villain[3] v; Loan[] loans; uint256 seed; uint256 public sales; uint256 public loansMade;

    function _r(uint256 n) internal returns (uint256) { seed = uint256(keccak256(abi.encode(seed))); return seed % n; }
    function setUp() public override {
        super.setUp();
        ms[0] = M(coin, rewards, market, owner, ALL_COINS);
        vm.deal(member, 1 ether); (IERC20 c, DailyRewards r, IRealMarket m,) = _start(member, 0.5 ether, "b"); ms[1] = M(c, r, m, member, ALL_COINS);
        v[0] = villain; v[1] = new Villain(starter); v[2] = new Villain(starter);
        for (uint256 i = 1; i < 3; i++) { vm.deal(address(v[i]), 50 ether); IERC20(WETH).transfer(address(v[i]), 100 ether); }
        DailyRewards own = v[2].start(0.05 ether); ms[2] = M(own.coin() == IERC20(address(0)) ? coin : own.coin(), own, IRealMarket(address(starter.market(own))), address(v[2]), ALL_COINS);
    }

    function _check() internal view {
        for (uint256 i; i < 3; i++) {
            M memory m = ms[i]; uint128 l = _locked(m.market); assertGe(l, m.locked, "unlocked");
            assertEq(m.coin.balanceOf(address(starter)), 0); assertEq(m.coin.totalSupply(), 1e27);
            uint160 p = _price(m.market); assertGe(p, START_PRICE, "below the start");
            assertGe(_weth(address(m.market)) + 2, uint256(l) * (p - START_PRICE) / 2 ** 96, "market owes more ETH than it has");
        }
        assertEq(_weth(address(starter)) + address(starter).balance, 0);
        for (uint256 i; i < 3; i++) assertEq(v[i].opened(), 0, "a door opened");
    }

    function _step() internal {
        uint256 k = _r(3); M storage m = ms[k]; uint256 w = _r(3); Villain who = v[w]; uint256 part = _r(1000) + 1; uint256 what = _r(20);
        who.setReenter(_r(6) == 0); who.aim(ms[_r(2) == 0 ? k : _r(3)].rewards, m.market);
        uint256 there = m.coin.balanceOf(address(m.rewards));
        if (what < 5) { uint256 eth = _weth(address(who)) * part / (_r(3) == 0 ? 1000 : 1e6); if (eth > 1) who.buy(m.market, address(who), eth); }
        else if (what < 10) { uint256 c = m.coin.balanceOf(address(who)) * part / 1000; if (c > 1e6) _sell(m, who, c); }
        else if (what < 13) {
            // Anywhere at all, thin or thick, also far below and above.
            int24 a = int24(int256(_r(5497))) * 200 + (_r(4) == 0 ? -887_200 : START); int24 b;
            if (_r(2) == 0) { a = _tick(m.market) / 200 * 200 - int24(int256(_r(20))) * 200; } if (a < -887_200) a = -887_200; if (a > 887_000) a = 887_000;
            b = a + 200 * int24(int256(_r(_r(2) == 0 ? 10 : 5000) + 1)); if (b > END) b = END;
            uint128 l = uint128(uint256(ALL_COINS) / [uint256(1e6), 1000, 10, 1][_r(4)] + _r(1e6));
            try who.lend(m.market, address(who), a, b, l) { loans.push(Loan(uint8(k), uint8(w), a, b, l)); loansMade++; } catch {}
        }
        else if (what < 15 && loans.length > 0) { uint256 i = _r(loans.length); Loan memory x = loans[i]; loans[i] = loans[loans.length - 1]; loans.pop(); v[x.who].leave(ms[x.m].market, x.a, x.b, x.l); }
        else if (what == 15) { starter.collect(m.rewards); assertGe(m.coin.balanceOf(address(m.rewards)), there); }
        else if (what == 16) { vm.deal(address(this), 1 ether); starter.add{value: part * 1e14}(m.rewards, 0); assertGt(m.coin.balanceOf(address(m.rewards)), there); }
        else if (what == 17) { uint256 a = m.coin.balanceOf(address(m.market)) * (part - 1) / 1000; uint256 b = _weth(address(m.market)) * _r(1000) / 1000; try who.flash(m.market, address(who), a, b) {} catch {} }
        else if (what == 18) { if (_r(2) == 0) _halfToTheExchange(m.market); else { vm.prank(exchangeOwner); m.market.setFeeProtocol(uint8(4 + _r(7)), 0); } vm.prank(exchangeOwner); m.market.collectProtocol(exchangeOwner, type(uint128).max, type(uint128).max); }
        else { try who.lend(m.market, address(starter), START, END, uint128(1e15 + _r(1e18))) { m.locked = _locked(m.market); } catch {} skip(_r(3 days)); }
    }
    function _sell(M storage m, Villain who, uint256 c) internal {
        uint256 least = _least(m.market, c); (uint256 eth, uint256 sold) = who.sell(m.market, address(who), c); sales++;
        assertEq(sold, c, "not all taken"); assertGe(eth + 1000 + eth / 1e9, least, "paid too little");
    }

    uint256 public purchases; uint256 public flashes; uint256 public reentries;
    function test_theStormReallyBlows() public {
        for (uint256 s; s < 6; s++) { uint256 clean = vm.snapshotState(); testFuzz_storm(s * 7919 + 13); emit log_named_uint("sales", sales); emit log_named_uint("loans", loansMade); emit log_named_uint("tries at doors", v[0].tries() + v[1].tries() + v[2].tries()); emit log_named_uint("price A over start, %", uint256(_price(ms[0].market)) * 100 / START_PRICE); vm.revertToState(clean); }
    }

    function testFuzz_storm(uint256 s) public {
        seed = s;
        for (uint256 i; i < 90; i++) { _step(); _check(); }
        // Some lenders stay for good. Everybody else goes and sells.
        while (loans.length > 0) { Loan memory x = loans[loans.length - 1]; loans.pop(); if (_r(3) > 0) v[x.who].leave(ms[x.m].market, x.a, x.b, x.l); }
        for (uint256 k; k < 3; k++) {
            M storage m = ms[k]; starter.collect(m.rewards); uint256 rest = m.coin.balanceOf(address(m.rewards));
            uint256 half = rest / 2; vm.prank(m.owner); m.rewards.takeBack(m.coin, address(v[k]), half);
            for (uint256 i; i < 3; i++) { v[i].setReenter(false); uint256 c = m.coin.balanceOf(address(v[i])); if (c > 1e6) _sell(m, v[i], c); }
        }
        _check(); assertGt(sales, 0);
    }
}
