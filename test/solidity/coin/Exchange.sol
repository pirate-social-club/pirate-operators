// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Test} from "../../../node_modules/forge-std/src/Test.sol";
import {ERC20} from "../../../node_modules/@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "../../../node_modules/@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {CoinStarter} from "../../../contracts/coin/CoinStarter.sol";
import {DailyRewards} from "../../../contracts/coin/DailyRewards.sol";
import {IFactory, IMarket, IWETH} from "../../../contracts/coin/Exchange.sol";

address constant WETH = 0x4200000000000000000000000000000000000006;
uint160 constant HIGHEST = 1_461_446_703_485_210_103_287_273_052_203_988_822_378_723_970_341;
uint160 constant LOWEST = 4_295_128_740;

interface IRealFactory is IFactory {
    function owner() external view returns (address);
}

interface IRealMarket is IMarket {
    function slot0() external view returns (uint160 price, int24 tick, uint16, uint16, uint16, uint8 ownersShare, bool);
    function positions(bytes32 key) external view returns (uint128 liquidity, uint256, uint256, uint128, uint128);
    function flash(address to, uint256 a, uint256 b, bytes calldata data) external;
    function setFeeProtocol(uint8 a, uint8 b) external;
    function collectProtocol(address to, uint128 a, uint128 b) external returns (uint128, uint128);
}

contract Weth is ERC20("Wrapped Ether", "WETH") {
    function deposit() external payable { _mint(msg.sender, msg.value); }
    function withdraw(uint256 a) external { _burn(msg.sender, a); (bool ok,) = msg.sender.call{value: a}(""); require(ok); }
}

/// Somebody who trades straight on a market, or lends it money.
contract Trader {
    function buy(IMarket m, uint256 eth) external returns (uint256 coins) { (int256 c,) = m.swap(address(this), false, int256(eth), HIGHEST, ""); return uint256(-c); }
    function sell(IMarket m, uint256 coins) external returns (uint256 eth, uint256 sold) { (int256 c, int256 e) = m.swap(address(this), true, int256(coins), LOWEST, ""); return (uint256(-e), uint256(c)); }
    function lend(IMarket m, int24 from, int24 to, uint128 l) external { m.mint(address(this), from, to, l, ""); }
    function leave(IMarket m, int24 from, int24 to, uint128 l) external { m.burn(from, to, l); m.collect(address(this), from, to, type(uint128).max, type(uint128).max); }
    /// Adds to somebody else's position, and gives to whoever has lent now.
    function lendFor(IMarket m, address whose, int24 from, int24 to, uint128 l) external { m.mint(whose, from, to, l, ""); }
    function give(IMarket m, uint256 eth) external { IRealMarket(address(m)).flash(address(this), 0, 0, abi.encode(eth)); }
    function uniswapV3FlashCallback(uint256, uint256, bytes calldata d) external { _pay(0, abi.decode(d, (uint256))); }
    function uniswapV3SwapCallback(int256 c, int256 e, bytes calldata) external { _pay(c > 0 ? uint256(c) : 0, e > 0 ? uint256(e) : 0); }
    function uniswapV3MintCallback(uint256 c, uint256 e, bytes calldata) external { _pay(c, e); }
    function _pay(uint256 c, uint256 e) private { if (c > 0) IERC20(IMarket(msg.sender).token0()).transfer(msg.sender, c); if (e > 0) IERC20(WETH).transfer(msg.sender, e); }
}

/// A launch on the exchange's own code: Uniswap's published build, not a copy
/// of ours. What runs on MegaETH is the same but for the owner's share of fees.
abstract contract OnTheExchange is Test {
    IRealFactory factory;
    CoinStarter starter;
    address owner = makeAddr("owner");
    address member = makeAddr("member");
    address signer = makeAddr("server");
    address exchangeOwner = makeAddr("exchange owner");

    function setUp() public virtual {
        vm.warp(1_800_000_000);
        vm.etch(WETH, address(new Weth()).code);
        bytes memory code = vm.getCode("node_modules/@uniswap/v3-core/artifacts/contracts/UniswapV3Factory.sol/UniswapV3Factory.json");
        address made;
        vm.prank(exchangeOwner);
        assembly { made := create(0, add(code, 0x20), mload(code)) }
        factory = IRealFactory(made);
        starter = new CoinStarter(factory, IWETH(WETH));
        vm.deal(owner, 100 ether);
    }

    function _args(bytes32 community) internal view returns (CoinStarter.Start memory) { return CoinStarter.Start(owner, community, keccak256(abi.encode("try", community)), "Harbor Lights", "HARBOR", signer); }
    function _start(address who, uint256 eth, bytes32 community) internal returns (IERC20 coin, DailyRewards rewards, IRealMarket market, uint256 coins) {
        address c; CoinStarter.Start memory a = _args(community); a.owner = who;
        vm.prank(who);
        (c, rewards, coins) = starter.start{value: eth}(a);
        (coin, market) = (IERC20(c), IRealMarket(address(starter.market(rewards))));
    }
    function _started(address who, bytes32 community) internal view returns (address r) { (DailyRewards d,) = starter.started(who, community); return address(d); }
    function _trader(uint256 eth) internal returns (Trader t) { t = new Trader(); vm.deal(address(this), eth); IWETH(WETH).deposit{value: eth}(); IERC20(WETH).transfer(address(t), eth); }
}
