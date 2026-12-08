// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

// TEST ONLY. Deployed inside eth_simulateV1 by test/vault.sim.mjs and on Base Sepolia by test/sepolia-mocks.mjs,
// never on mainnet. Anyone can change their state; that is the point.

interface IERC20Move {
    function transfer(address to, uint256 amount) external returns (bool);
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
/// Test switches: uiMultiplier() can be made to revert, and a one-shot hook calls any contract from inside mint
/// (that is, from inside the swap), for reentrancy and effects-before-interaction probes.
contract MockToken {
    uint8 public constant decimals = 8;
    uint256 private immutable _multiplier;
    bool public multiplierReverts;
    mapping(address => uint256) public balanceOf;
    address public hookTarget;
    bytes public hookData;
    bytes public hookReturn;

    constructor(uint256 uiMultiplier_) {
        _multiplier = uiMultiplier_;
    }

    function uiMultiplier() external view returns (uint256) {
        require(!multiplierReverts, "no multiplier");
        return _multiplier;
    }

    function setMultiplierReverts(bool on) external {
        multiplierReverts = on;
    }

    function balanceOfUI(address account) external view returns (uint256) {
        return balanceOf[account] * _multiplier / 1e18;
    }

    function setHook(address target, bytes calldata data) external {
        hookTarget = target;
        hookData = data;
    }

    function mint(address to, uint256 rawAmount) external {
        balanceOf[to] += rawAmount;
        address target = hookTarget;
        if (target != address(0)) {
            hookTarget = address(0); // one shot
            (bool ok, bytes memory ret) = target.call(hookData);
            if (!ok) {
                assembly {
                    revert(add(ret, 32), mload(ret))
                }
            }
            hookReturn = ret;
        }
    }
}

/// Router + factory in one: pulls USDC and mints MockToken at `price` (USD per raw token, 8 decimals),
/// scaled by outBps (10_000 = exactly the feed price). Enforces amountOutMinimum like the Aerodrome CL router and
/// records the last one it saw. refundWei > 0 turns it into a broken router that pulls nothing and sends USDC back.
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
    uint256 public refundWei;
    uint256 public lastMinOut;

    constructor(address usdc_, MockToken token_, uint256 price_) {
        usdc = usdc_;
        token = token_;
        price = price_;
    }

    function setOutBps(uint256 outBps_) external {
        outBps = outBps_;
    }

    function setRefundWei(uint256 refundWei_) external {
        refundWei = refundWei_;
    }

    function factory() external view returns (address) {
        return address(this);
    }

    function getPool(address, address, int24) external view returns (address) {
        return address(this);
    }

    function exactInputSingle(ExactInputSingleParams calldata p) external payable returns (uint256 out) {
        lastMinOut = p.amountOutMinimum;
        if (refundWei != 0) {
            require(IERC20Move(usdc).transfer(msg.sender, refundWei), "refund");
        } else {
            require(IERC20Move(usdc).transferFrom(msg.sender, address(this), p.amountIn), "pull");
        }
        // usdIn (6 dec) x 10^(8 feed + 8 token) / (price x 10^6) = raw tokens at the feed price
        out = p.amountIn * 1e10 / price * outBps / 10_000;
        require(out >= p.amountOutMinimum, "Too little received");
        token.mint(p.recipient, out);
    }
}

/// A "vault" whose buy() reports success without moving anything: lib/chain.mjs must not take a successful call and
/// a return value as proof; it checks the balance deltas and the Purchased event itself. emitEvent makes it also log
/// a Purchased that matches the call.
contract MockLyingVault {
    event Purchased(
        address indexed token, uint256 multiplier, uint256 clPrice, uint256 usdIn, uint256 received, uint256 spentFrom, uint256 spentTo
    );

    bool public immutable emitEvent;

    constructor(bool emitEvent_) {
        emitEvent = emitEvent_;
    }

    function buy(address token, uint256 usdIn) external returns (uint256) {
        if (emitEvent) emit Purchased(token, 0, 0, usdIn, usdIn, 0, usdIn);
        return usdIn;
    }
}
