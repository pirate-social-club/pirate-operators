// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {ERC20} from "../../node_modules/@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// One community's coin: a billion of them, all made at once. Nobody can make
/// more, stop a transfer, charge for one or change anything later.
contract Coin is ERC20 {
    constructor(string memory name_, string memory symbol_) ERC20(name_, symbol_) {
        _mint(msg.sender, 1_000_000_000e18);
    }
}
