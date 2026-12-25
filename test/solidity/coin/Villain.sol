// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

// Hostile callers for the tests: reentry from every callback, and a coin that
// answers and calls whatever it likes.
import {ERC20} from "../../../node_modules/@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "../../../node_modules/@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {CoinStarter} from "../../../contracts/coin/CoinStarter.sol";
import {DailyRewards} from "../../../contracts/coin/DailyRewards.sol";
import {IMarket, IWETH} from "../../../contracts/coin/Exchange.sol";
import {HIGHEST, IRealMarket, LOWEST, OnTheExchange, Trader, WETH} from "./Exchange.sol";

interface IFlash { function flash(address to, uint256 a, uint256 b, bytes calldata data) external; }

/// Trades, lends and borrows on a market and, while the market waits for its
/// money, tries every door of the launch contract.
contract Villain {
    CoinStarter immutable S;
    DailyRewards public target;
    IMarket public other;
    bytes32 serial;
    uint256 public opened; // doors that let something out
    uint256 public tries;
    bool public reenter = true;

    constructor(CoinStarter s) payable { S = s; }
    receive() external payable {}
    function aim(DailyRewards t, IMarket o) external { (target, other) = (t, o); }
    function setReenter(bool on) external { reenter = on; }

    function buy(IMarket m, address to, uint256 eth) external returns (uint256 c) { (int256 a,) = m.swap(to, false, int256(eth), HIGHEST, ""); return uint256(-a); }
    function sell(IMarket m, address to, uint256 coins) external returns (uint256 eth, uint256 sold) { (int256 c, int256 e) = m.swap(to, true, int256(coins), LOWEST, ""); return (uint256(-e), uint256(c)); }
    function lend(IMarket m, address who, int24 a, int24 b, uint128 l) external { m.mint(who, a, b, l, ""); }
    function leave(IMarket m, int24 a, int24 b, uint128 l) external { m.burn(a, b, l); m.collect(address(this), a, b, type(uint128).max, type(uint128).max); }
    function flash(IMarket m, address to, uint256 a, uint256 b) external { IFlash(address(m)).flash(to, a, b, abi.encode(a, b)); }
    function start(uint256 eth) external returns (DailyRewards r) { (, r,) = S.start{value: eth}(CoinStarter.Start(address(this), "villain", serial = keccak256(abi.encode(serial)), "V", "V", address(this))); }

    function _try(bytes memory call, uint256 value) private returns (bool ok) { tries++; (ok,) = address(S).call{value: value}(call); }
    function _doors(address market) private {
        if (!reenter) return;
        reenter = false;
        IERC20 c = IERC20(IMarket(market).token0());
        // Asking for money that is not ours.
        if (_try(abi.encodeCall(S.uniswapV3SwapCallback, (int256(1), int256(1), "")), 0)) opened++;
        if (_try(abi.encodeCall(S.uniswapV3MintCallback, (1, 1, "")), 0)) opened++;
        if (_try(abi.encodeCall(S.uniswapV3SwapCallback, (int256(0), int256(0), "")), 0)) opened++;
        // The market in use is closed for everybody, the launch contract too.
        if (address(target) != address(0) && address(S.market(target)) == market) {
            if (_try(abi.encodeCall(S.collect, (target)), 0)) opened++;
            if (address(this).balance > 1 ether && _try(abi.encodeCall(S.add, (target, 0)), 1 ether)) opened++;
        }
        // A launch of our own in the middle of it works and touches nobody.
        if (address(this).balance > 1 ether) {
            uint256 before = c.balanceOf(address(this));
            tries++;
            try S.start{value: 0.01 ether}(CoinStarter.Start(address(this), keccak256(abi.encode("in between", tries)), serial = keccak256(abi.encode(serial)), "V", "V", address(this))) returns (address, DailyRewards r, uint256) {
                S.add{value: 0.01 ether}(r, 0); S.collect(r);
            } catch { opened += 1000; }
            if (c.balanceOf(address(this)) != before) opened++;
        }
        reenter = true;
    }
    function uniswapV3SwapCallback(int256 c, int256 e, bytes calldata) external { _doors(msg.sender); _pay(c > 0 ? uint256(c) : 0, e > 0 ? uint256(e) : 0); }
    function uniswapV3MintCallback(uint256 c, uint256 e, bytes calldata) external { _doors(msg.sender); _pay(c, e); }
    function uniswapV3FlashCallback(uint256 fa, uint256 fb, bytes calldata d) external { _doors(msg.sender); (uint256 a, uint256 b) = abi.decode(d, (uint256, uint256)); _pay(a + fa, b + fb); }
    function _pay(uint256 c, uint256 e) private { if (c > 0) IERC20(IMarket(msg.sender).token0()).transfer(msg.sender, c); if (e > 0) IERC20(WETH).transfer(msg.sender, e); }
}

/// A coin that answers and calls whatever it likes, with a real market.
contract EvilCoin is ERC20("Evil", "EVIL") {
    CoinStarter immutable S;
    address public token0; // pretends to be a market of somebody's coin
    bool on; uint256 public opened; uint256 public tries;
    DailyRewards target;
    constructor(CoinStarter s) { S = s; _mint(msg.sender, 1e30); }
    function arm(address coin, DailyRewards t) external { (token0, target, on) = (coin, t, true); }
    function _update(address a, address b, uint256 v) internal override {
        super._update(a, b, v);
        if (!on) return;
        on = false; bool ok;
        tries++; (ok,) = address(S).call(abi.encodeCall(S.uniswapV3SwapCallback, (int256(0), int256(1), ""))); if (ok) opened++;
        tries++; (ok,) = address(S).call(abi.encodeCall(S.uniswapV3MintCallback, (1, 0, ""))); if (ok) opened++;
        tries++; (ok,) = address(S).call(abi.encodeCall(S.collect, (target))); if (!ok) opened += 1000; // harmless and allowed
        on = true;
    }
}

/// A launched coin, and somebody with plenty of money who means it harm.
abstract contract WithAVillain is OnTheExchange {
    int24 constant START = -212_200;
    int24 constant END = 887_200;
    uint160 constant START_PRICE = 1_955_444_564_942_424_144_232_959;
    uint128 constant ALL_COINS = 24_681_180_313_759_813_071_903;

    IERC20 coin; DailyRewards rewards; IRealMarket market; uint256 bought;
    Villain villain;

    function setUp() public virtual override {
        super.setUp();
        (coin, rewards, market, bought) = _start(owner, 0.032 ether, "one");
        villain = new Villain(starter); vm.deal(address(villain), 1000 ether);
        vm.deal(address(this), 10_000 ether); IWETH(WETH).deposit{value: 10_000 ether}(); IERC20(WETH).transfer(address(villain), 5000 ether);
        villain.aim(rewards, market);
    }
    receive() external payable {}

    function _locked(IRealMarket m) internal view returns (uint128 l) { (l,,,,) = m.positions(keccak256(abi.encodePacked(address(starter), START, END))); }
    function _price(IRealMarket m) internal view returns (uint160 p) { (p,,,,,,) = m.slot0(); }
    function _tick(IRealMarket m) internal view returns (int24 t) { (, t,,,,,) = m.slot0(); }
    function _weth(address a) internal view returns (uint256) { return IERC20(WETH).balanceOf(a); }
    function _empty() internal view { assertEq(coin.balanceOf(address(starter)) + _weth(address(starter)) + address(starter).balance, 0, "left in the launch contract"); }
    function _halfToTheExchange(IRealMarket m) internal { uint256 s = uint256(vm.load(address(m), 0)); s = s & ~(uint256(0xff) << 232) | (uint256(0x22) << 232); vm.store(address(m), 0, bytes32(s)); (,,,,, uint8 share,) = m.slot0(); assertEq(share, 0x22); }

    /// What our locked part alone pays for these coins, rounded down.
    function _least(IRealMarket m, uint256 coins) internal view returns (uint256) {
        uint256 p = _price(m); if (p <= START_PRICE) return 0;
        uint256 l = _locked(m); uint256 inn = coins * 99 / 100;
        // next = L*p / (L + inn*p/2^96), and never below the start
        uint256 next = (l * p) / (l + inn * p / 2 ** 96 + 1); if (next < START_PRICE) next = START_PRICE;
        uint256 eth = l * (p - next) / 2 ** 96; return eth > 50 ? eth - 50 - eth / 1e12 : 0;
    }
}
