// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Test} from "../../node_modules/forge-std/src/Test.sol";
import {console} from "../../node_modules/forge-std/src/console.sol";
import {IERC20} from "../../node_modules/@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {CoinStarter} from "../../contracts/coin/CoinStarter.sol";
import {DailyRewards} from "../../contracts/coin/DailyRewards.sol";
import {IWETH} from "../../contracts/coin/Exchange.sol";
import {IRealFactory, IRealMarket, WETH} from "../solidity/coin/Exchange.sol";

interface IRouter {
    struct Single { address tokenIn; address tokenOut; uint24 fee; address recipient; uint256 amountIn; uint256 amountOutMinimum; uint160 sqrtPriceLimitX96; }
    struct Path { bytes path; address recipient; uint256 amountIn; uint256 amountOutMinimum; }
    function exactInputSingle(Single calldata) external payable returns (uint256);
    function exactInput(Path calldata) external payable returns (uint256);
}

/// A whole turn against Kumbaya's exchange as it runs on MegaETH's main
/// network, in a private copy of its state: nothing is sent, no money is used.
contract MainTest is Test {
    IRealFactory constant FACTORY = IRealFactory(0x68b34591f662508076927803c567Cc8006988a09);
    IRouter constant ROUTER = IRouter(0xE5BbEF8De2DB447a7432A47EBa58924d94eE470e);
    address constant USDM = 0xFAfDdbb3FC7688494971a79cc65DCa3EF82079E7;

    address owner = makeAddr("owner");
    address stranger = makeAddr("stranger");
    address member = makeAddr("member");
    CoinStarter starter;
    DailyRewards rewards;
    IRealMarket market;
    IERC20 coin;

    function _swap(address from, address to, uint256 amount, uint256 eth) internal returns (uint256) {
        return ROUTER.exactInputSingle{value: eth}(IRouter.Single(from, to, 10_000, stranger, amount, 0, 0));
    }

    function test_aWholeTurnOnKumbaya() public {
        vm.createSelectFork("https://mainnet.megaeth.com/rpc");
        vm.deal(owner, 1 ether); vm.deal(stranger, 1 ether);
        starter = new CoinStarter(FACTORY, IWETH(WETH));
        _launch();
        // A stranger buys with Kumbaya's own router, as its site does.
        vm.prank(stranger); assertGt(_swap(WETH, address(coin), 0.1 ether, 0.1 ether), 0);
        _memberSwapsToDollars();
        _fees();
        _everybodySells();
    }

    function _launch() internal {
        (address signer,) = makeAddrAndKey("server");
        vm.prank(owner);
        (address c, DailyRewards r, uint256 coins) = starter.start{value: 0.032 ether}(CoinStarter.Start(owner, "one", "try", "Harbor Lights", "HARBOR", signer));
        (coin, rewards, market) = (IERC20(c), r, IRealMarket(address(starter.market(r))));
        console.log("0.032 ETH bought million coins:", coins / 1e24);
        assertEq(address(market), FACTORY.getPool(c, WETH, 10_000));
        assertEq(coin.balanceOf(address(market)) + coin.balanceOf(address(rewards)), 1e27);
    }

    function _memberSwapsToDollars() internal {
        (, uint256 key) = makeAddrAndKey("server");
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, rewards.sendHash("a", member, 20_000e18));
        rewards.send("a", member, 20_000e18, abi.encodePacked(r, s, v));
        vm.startPrank(member); coin.approve(address(ROUTER), 20_000e18);
        uint256 dollars = ROUTER.exactInput(IRouter.Path(abi.encodePacked(address(coin), uint24(10_000), WETH, uint24(3000), USDM), member, 20_000e18, 1));
        vm.stopPrank();
        assertEq(IERC20(USDM).balanceOf(member), dollars);
        console.log("20,000 coins gave dollars, in millionths:", dollars / 1e12);
    }

    /// The exchange's owner may keep half of the fees from now on, and no more.
    function _fees() internal {
        vm.startPrank(FACTORY.owner());
        vm.expectRevert(); market.setFeeProtocol(1, 1);
        market.setFeeProtocol(2, 2);
        vm.stopPrank();
        vm.prank(stranger); _swap(WETH, address(coin), 0.1 ether, 0.1 ether);
        (uint256 coins, uint256 eth) = starter.collect(rewards);
        assertApproxEqRel(coins, 200e18, 1e9); assertApproxEqRel(eth, 0.00032 ether + 0.001 ether + 0.0005 ether, 1e9);
        assertEq(IERC20(WETH).balanceOf(address(rewards)), eth);
    }

    function _everybodySells() internal {
        uint256 rest = coin.balanceOf(address(rewards));
        vm.prank(owner); rewards.takeBack(coin, stranger, rest);
        uint256 all = coin.balanceOf(stranger);
        vm.startPrank(stranger); coin.approve(address(ROUTER), all);
        uint256 back = _swap(address(coin), WETH, all, 0);
        vm.stopPrank();
        assertEq(coin.balanceOf(stranger), 0); assertGt(back, 0.225 ether);
        (uint160 price,,,,,,) = market.slot0(); assertGe(price, 1_955_444_564_942_424_144_232_959);
    }
}
