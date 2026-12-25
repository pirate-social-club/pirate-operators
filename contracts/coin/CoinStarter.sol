// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Create2} from "../../node_modules/@openzeppelin/contracts/utils/Create2.sol";
import {IERC20} from "../../node_modules/@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Coin} from "./Coin.sol";
import {DailyRewards} from "./DailyRewards.sol";
import {IFactory, IMarket, IWETH} from "./Exchange.sol";

/// Launches a community's coin in one transaction: makes the coin, opens its
/// market on the exchange, locks the whole supply in there and buys the first
/// coins for the community's rewards. Either all of it happens or none of it.
///
/// This contract holds every market for good. It has no owner and no key, and
/// the only thing it can take out of a market is trading fees, which go to that
/// community's rewards. So the coins and the ETH in a market move by trading
/// and in no other way.
contract CoinStarter {
    /// The market keeps 1% of each trade.
    uint24 private constant FEE = 10_000;

    /// A market reaches from the starting price up to the highest the exchange
    /// knows, so it never runs out of coins. At the start all coins together are
    /// worth about 0.61 ETH. Prices are steps of 0.01%, as the exchange counts.
    int24 private constant START = -212_200;
    int24 private constant END = 887_200;
    /// The same starting price as the exchange stores it, and a billion coins
    /// spread over that whole range. The tests check both against the exchange.
    uint160 private constant START_PRICE = 1_955_444_564_942_424_144_232_959;
    uint128 private constant ALL_COINS = 24_681_180_313_759_813_071_903;
    /// Buy at any price; the caller's lowest number of coins is the protection.
    uint160 private constant NO_LIMIT = 1_461_446_703_485_210_103_287_273_052_203_988_822_378_723_970_341;

    IFactory public immutable factory;
    IWETH public immutable weth;

    struct Launch {
        DailyRewards rewards;
        bytes32 attempt;
    }

    /// One launch per owner and community. A second approval, from another
    /// browser tab for example, fails instead of spending the money twice.
    mapping(address owner => mapping(bytes32 community => Launch)) public started;
    mapping(DailyRewards rewards => IMarket) public market;

    struct Start {
        /// Who has to send this. The app looks for the coin under this wallet, so
        /// if another one paid, it would find nothing and ask for the money again.
        address owner;
        bytes32 community;
        /// A number the app draws anew for every approval it prepares. It tells
        /// afterwards which one went through, and it hides the coin's address
        /// until then.
        bytes32 attempt;
        string name;
        string symbol;
        /// The community's server, which signs what members send.
        address signer;
    }

    event Started(address indexed owner, address indexed coin, address indexed rewards, uint256 spent, uint256 coins);
    event Added(address indexed from, address indexed rewards, uint256 spent, uint256 coins);
    event Collected(address indexed rewards, uint256 coins, uint256 eth);

    error WrongWallet();
    error AlreadyStarted();
    error PurchaseFailed();
    error TooFewCoins(uint256 coins);
    error NotStartedHere();
    error NotAMarket();

    constructor(IFactory factory_, IWETH weth_) {
        (factory, weth) = (factory_, weth_);
    }

    /// The sender becomes the owner. Nobody can trade before the first purchase,
    /// so the same ETH always buys the same number of coins here.
    function start(Start calldata s) external payable returns (address coin, DailyRewards rewards, uint256 coins) {
        if (msg.sender != s.owner) revert WrongWallet();
        if (address(started[msg.sender][s.community].rewards) != address(0)) revert AlreadyStarted();

        coin = _make(s);
        IMarket m = IMarket(factory.createPool(coin, address(weth), FEE));
        m.initialize(START_PRICE);
        m.mint(address(this), START, END, ALL_COINS, "");
        coins = _buy(m, address(this));

        // A stolen server key can give away a twentieth a day until it is stopped.
        rewards = new DailyRewards(msg.sender, s.signer, coins / 20, IERC20(coin));
        started[msg.sender][s.community] = Launch(rewards, s.attempt);
        market[rewards] = m;
        // With the crumbs that rounding kept out of the market.
        IERC20(coin).transfer(address(rewards), IERC20(coin).balanceOf(address(this)));
        emit Started(msg.sender, coin, address(rewards), msg.value, coins);
    }

    /// Buys more coins into the rewards. Anyone may; it is a gift.
    function add(DailyRewards rewards, uint256 minCoins) external payable returns (uint256 coins) {
        coins = _buy(_marketOf(rewards), address(rewards));
        if (coins < minCoins) revert TooFewCoins(coins);
        emit Added(msg.sender, address(rewards), msg.value, coins);
    }

    /// Brings the trading fees so far, coins and ETH, into the rewards. Anyone
    /// may. Taking out nothing, the zero, only makes the market count the fees;
    /// that zero is what keeps the market locked.
    function collect(DailyRewards rewards) external returns (uint256 coins, uint256 eth) {
        IMarket m = _marketOf(rewards);
        m.burn(START, END, 0);
        (coins, eth) = m.collect(address(rewards), START, END, type(uint128).max, type(uint128).max);
        emit Collected(address(rewards), coins, eth);
    }

    /// The exchange sorts a pair by address, and the coin has to come before
    /// WETH, or its price would count the other way round. WETH starts with
    /// 0x42, so about one address in four will do. An address that already has a
    /// market is passed over too: anybody can open one in advance, at a price of
    /// their own, to spoil a launch.
    function _make(Start calldata s) private returns (address coin) {
        bytes memory code = abi.encodePacked(type(Coin).creationCode, abi.encode(s.name, s.symbol));
        bytes32 codeHash = keccak256(code);
        bytes32 salt = keccak256(abi.encode(msg.sender, s.attempt));
        while (true) {
            coin = Create2.computeAddress(salt, codeHash);
            if (coin < address(weth) && factory.getPool(coin, address(weth), FEE) == address(0)) break;
            salt = keccak256(abi.encode(salt));
        }
        Create2.deploy(0, salt, code);
    }

    function _buy(IMarket m, address to) private returns (uint256 coins) {
        if (msg.value == 0) revert PurchaseFailed();
        weth.deposit{value: msg.value}();
        (int256 out, int256 spent) = m.swap(to, false, int256(msg.value), NO_LIMIT, "");
        coins = uint256(-out);
        // A payment of next to nothing must not use up the one launch, and none
        // of a payment may stay here.
        if (coins == 0 || uint256(spent) != msg.value) revert PurchaseFailed();
    }

    function _marketOf(DailyRewards rewards) private view returns (IMarket m) {
        m = market[rewards];
        if (address(m) == address(0)) revert NotStartedHere();
    }

    /// The market asks for the coins that are being locked in it.
    function uniswapV3MintCallback(uint256 coins, uint256, bytes calldata) external {
        IERC20(_coinOfCaller()).transfer(msg.sender, coins);
    }

    /// The market asks for the ETH of a purchase.
    function uniswapV3SwapCallback(int256, int256 eth, bytes calldata) external {
        _coinOfCaller();
        weth.transfer(msg.sender, uint256(eth));
    }

    /// Answers only real markets of the exchange. Those call back nobody but the
    /// one who is using them, so only this contract's own calls lead here.
    function _coinOfCaller() private view returns (address coin) {
        coin = IMarket(msg.sender).token0();
        if (factory.getPool(coin, address(weth), FEE) != msg.sender) revert NotAMarket();
    }
}
