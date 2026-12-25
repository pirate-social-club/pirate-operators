// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {IERC20} from "../../node_modules/@openzeppelin/contracts/token/ERC20/IERC20.sol";

// The parts of Kumbaya's exchange used here. It is Uniswap V3: on 25 December
// 2026 the code running on both MegaETH networks differed from the published
// original in one rule only. The exchange's owner may keep up to a half of a
// market's trading fees, not up to a quarter. Nothing lets it touch the rest.

interface IFactory {
    function getPool(address a, address b, uint24 fee) external view returns (address market);
    function createPool(address a, address b, uint24 fee) external returns (address market);
}

interface IMarket {
    function token0() external view returns (address);
    function initialize(uint160 startPrice) external;
    function mint(address owner, int24 from, int24 to, uint128 liquidity, bytes calldata data)
        external
        returns (uint256 coins, uint256 eth);
    function burn(int24 from, int24 to, uint128 liquidity) external returns (uint256 coins, uint256 eth);
    function collect(address to, int24 from, int24 to_, uint128 mostCoins, uint128 mostEth)
        external
        returns (uint128 coins, uint128 eth);
    function swap(address to, bool sellsCoins, int256 amount, uint160 priceLimit, bytes calldata data)
        external
        returns (int256 coins, int256 eth);
}

interface IWETH is IERC20 {
    function deposit() external payable;
}
