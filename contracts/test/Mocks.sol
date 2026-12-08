// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

// TEST ONLY. Deployed inside eth_simulateV1 by test/vault.sim.mjs, never on a real chain.
// Anyone can change their state; that is the point.

interface IERC20Pull {
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
}

/// Chainlink-shaped feed whose answer and updatedAt the test sets.
contract MockFeed {
    uint8 public immutable decimals;
    int256 public answer;
    uint256 public updatedAt;

    constructor(uint8 decimals_, int256 answer_, uint256 updatedAt_) {
        decimals = decimals_;
        answer = answer_;
        updatedAt = updatedAt_;
    }

    function set(int256 answer_, uint256 updatedAt_) external {
        answer = answer_;
        updatedAt = updatedAt_;
    }

    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
        return (1, answer, updatedAt, updatedAt, 1);
    }
}

/// B20-shaped token: balanceOf is raw, balanceOfUI = raw x uiMultiplier (like SNDKc, multiplier 8).
contract MockToken {
    uint8 public constant decimals = 8;
    uint256 public immutable uiMultiplier;
    mapping(address => uint256) public balanceOf;

    constructor(uint256 uiMultiplier_) {
        uiMultiplier = uiMultiplier_;
    }

    function balanceOfUI(address account) external view returns (uint256) {
        return balanceOf[account] * uiMultiplier / 1e18;
    }

    function mint(address to, uint256 rawAmount) external {
        balanceOf[to] += rawAmount;
    }
}

/// Router + factory in one: pulls USDC and mints MockToken at `price` (USD per raw token, 8 decimals),
/// scaled by outBps (10_000 = exactly the feed price).
contract MockRouter {
    struct ExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        int24 tickSpacing;
        address recipient;
        uint256 deadline;
        uint256 amountIn;
        uint256 amountOutMinimum;
        uint160 sqrtPriceLimitX96;
    }

    address public immutable usdc;
    MockToken public immutable token;
    uint256 public immutable price;
    uint256 public outBps = 10_000;

    constructor(address usdc_, MockToken token_, uint256 price_) {
        usdc = usdc_;
        token = token_;
        price = price_;
    }

    function setOutBps(uint256 outBps_) external {
        outBps = outBps_;
    }

    function factory() external view returns (address) {
        return address(this);
    }

    function getPool(address, address, int24) external view returns (address) {
        return address(this);
    }

    function exactInputSingle(ExactInputSingleParams calldata p) external payable returns (uint256 out) {
        require(IERC20Pull(usdc).transferFrom(msg.sender, address(this), p.amountIn), "pull");
        // usdIn (6 dec) x 10^(8 feed + 8 token) / (price x 10^6) = raw tokens at the feed price
        out = p.amountIn * 1e10 / price * outBps / 10_000;
        token.mint(p.recipient, out);
    }
}
