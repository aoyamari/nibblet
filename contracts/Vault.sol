// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/*
  Vault: the x402 payTo of the `preflight` endpoint, Base mainnet. No withdraw path (D1), no setters except setBlackout.

  allocate(refs)                                    agent or owner (Hermes #1), nonReentrant
    inflow = USDC.balanceOf(vault) - recordedBalance      only money that is new since the last allocate
    each ref (authorizer, nonce, amount): USDC.authorizationState must be true and it is claimed once
    (AlreadyClaimed); together the refs may not claim more than inflow (ClaimExceedsInflow), because a
    cancelled EIP-3009 authorization also reads as "used" but brings no money
    split 30/10/60 (D22, Hermes #8):
      ├─ reserve = 30% of inflow                              ──► reservedUSDC (only ever goes up, never spent)
      ├─ opex    = 10% of inflow, capped at $0.20 per UTC day ──► opexWallet (immutable)
      └─ invest  = the rest (60%, more once the opex cap binds) ──► investTotal, range [investFrom, investTo)
    invest is a BUDGET, not a purchase: allocate buys nothing. buy() spends the budget later, and the per-token
    spend cap (40% of cumulative invest) means spending all of it takes at least 3 allowlisted tokens (40+40+20).

  buy(token, usdIn)                                 agent or owner, nonReentrant
    NotOwner → NotAllowed → Blackout → StalePrice → ExceedsBudget → CapExceeded → BelowMinimum   (Hermes #2)
    → effects first: spent[token], spentTotal and recordedBalance move before any external call (CEI)
    → swap on the token's immutable route, amountOutMinimum = 98% of usdIn / feed (the router enforces it)
    → Deviation if tokens received are outside ±2% of usdIn / feed, or USDC did not fall by exactly usdIn
    spentTotal range [spentFrom, spentTo); the verifier maps spent ranges onto invest ranges to get fundedBy[] (R14)

  check(token, usdIn) returns the reason buy would revert with, minus NotOwner and Deviation (needs a swap).

  Routes: each pool must equal clFactory.getPool(USDC, token, tickSpacing), and each router must report clFactory
  as its factory, so the router swaps through exactly the allowlisted pool. The pool is never taken from the
  router. clFactory is set at deploy: the Aerodrome CL factory on Base, pinned in config and checked by deploy.mjs.

  Units: USDC 6 decimals. The NAV feed answer is USD per RAW token; B20 balanceOf and Transfer values are raw
  (evidence/b20_raw_vs_ui.txt), so expected raw tokens = usdIn / answer, never times the UI multiplier.

  Invariants, asserted at the end of allocate and buy (Hermes #3):
    USDC.balanceOf(vault) >= reservedUSDC
    USDC.balanceOf(vault) >= recordedBalance == reservedUSDC + investTotal - spentTotal
  setBlackout moves no money and does not assert them, so the owner can always halt buys.
*/

interface IERC20 {
    function balanceOf(address account) external view returns (uint256);
    function transfer(address to, uint256 amount) external returns (bool);
    function approve(address spender, uint256 amount) external returns (bool);
    function decimals() external view returns (uint8);
}

interface IUSDC is IERC20 {
    function authorizationState(address authorizer, bytes32 nonce) external view returns (bool);
}

interface IFeed {
    function decimals() external view returns (uint8);
    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80);
}

interface IERC8056 {
    function uiMultiplier() external view returns (uint256);
}

interface ICLFactory {
    function getPool(address tokenA, address tokenB, int24 tickSpacing) external view returns (address);
}

interface ICLRouter {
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

    function factory() external view returns (address);
    function exactInputSingle(ExactInputSingleParams calldata params) external payable returns (uint256 amountOut);
}

contract Vault {
    error NotOwner();
    error NotAllowed();
    error Blackout();
    error StalePrice();
    error ExceedsBudget();
    error CapExceeded();
    error BelowMinimum();
    error Deviation();
    error AlreadyClaimed();
    error UnusedAuthorization();
    error ClaimExceedsInflow();
    error Reentrancy();
    error ZeroAmount(); // the feed-implied amount, or the amount received, is zero
    error BadConfig(); // constructor only

    /// One x402 payment: the EIP-3009 (authorizer, nonce) pair and the amount it paid. The vault checks that the
    /// authorization was used, is claimed once, and that the refs of one allocate fit inside its inflow;
    /// destination and amount of each Transfer are checked by the verifier.
    struct Ref {
        address authorizer;
        bytes32 nonce;
        uint256 amount;
    }

    struct Route {
        address feed;
        address router;
        address pool;
        int24 tickSpacing;
        uint8 feedDecimals;
        uint8 tokenDecimals;
    }

    struct Claim {
        uint256 amount;
        uint256 allocationId; // 0 = unclaimed
    }

    event Allocated(
        uint256 indexed id, Ref[] refs, uint256 inflow, uint256 opex, uint256 reserve, uint256 investFrom, uint256 investTo
    );
    event Purchased(
        address indexed token,
        uint256 multiplier, // token.uiMultiplier() at purchase time, 0 if the token does not answer
        uint256 clPrice,
        uint256 usdIn,
        uint256 received,
        uint256 spentFrom,
        uint256 spentTo
    );
    event BlackoutSet(address indexed token, uint256 until);

    uint256 public constant RESERVE_BPS = 3_000; // 30% of inflow
    uint256 public constant OPEX_BPS = 1_000; // 10% of inflow ...
    uint256 public constant OPEX_PER_DAY = 200_000; // ... capped at $0.20 per UTC day
    uint256 public constant CAP_BPS = 4_000; // per-token spend cap: 40% of cumulative invest
    uint256 public constant MIN_BUY = 500_000; // $0.50
    uint256 public constant MAX_FEED_AGE = 4 hours;
    uint256 public constant DEVIATION_BPS = 200; // ±2%

    IUSDC public immutable usdc;
    address public immutable clFactory; // the only source of truth for pool addresses
    address public immutable owner;
    address public immutable agent;
    address public immutable opexWallet;
    uint256 public immutable deployBlock; // where the verifier stops scanning backwards (R17)

    address[] private _tokens;
    mapping(address => Route) public routes;
    mapping(address => uint256) public spent;
    mapping(address => uint256) public blackoutUntil;
    mapping(bytes32 => Claim) private _claims;

    uint256 public recordedBalance;
    uint256 public reservedUSDC;
    uint256 public investTotal;
    uint256 public spentTotal;
    uint256 public allocationCount;
    uint256 public opexDay;
    uint256 public opexUsedToday;
    bool private _locked;

    /// One lock for allocate and buy: a callback during a swap can re-enter neither.
    modifier nonReentrant() {
        if (_locked) revert Reentrancy();
        _locked = true;
        _;
        _locked = false;
    }

    constructor(
        address usdc_,
        address clFactory_,
        address agent_,
        address opexWallet_,
        address[] memory tokens_,
        address[] memory feeds_,
        address[] memory routers_,
        address[] memory pools_,
        int24[] memory tickSpacings_
    ) {
        uint256 n = tokens_.length;
        if (
            usdc_ == address(0) || clFactory_ == address(0) || agent_ == address(0) || opexWallet_ == address(0)
                || n == 0 || feeds_.length != n || routers_.length != n || pools_.length != n || tickSpacings_.length != n
        ) revert BadConfig();
        usdc = IUSDC(usdc_);
        clFactory = clFactory_;
        owner = msg.sender;
        agent = agent_;
        opexWallet = opexWallet_;
        deployBlock = block.number;
        for (uint256 i; i < n; ++i) {
            _addRoute(usdc_, clFactory_, tokens_[i], feeds_[i], routers_[i], pools_[i], tickSpacings_[i]);
        }
    }

    // ---------------------------------------------------------------- allocate

    function allocate(Ref[] calldata refs) external nonReentrant returns (uint256 id) {
        _onlyAgentOrOwner();
        uint256 balance = usdc.balanceOf(address(this));
        if (balance < recordedBalance) revert Deviation(); // USDC left without bookkeeping; never Panic(0x11)
        uint256 inflow = balance - recordedBalance;

        id = ++allocationCount;
        uint256 claimed;
        for (uint256 i; i < refs.length; ++i) {
            bytes32 key = keccak256(abi.encode(refs[i].authorizer, refs[i].nonce));
            if (_claims[key].allocationId != 0) revert AlreadyClaimed();
            if (!usdc.authorizationState(refs[i].authorizer, refs[i].nonce)) revert UnusedAuthorization();
            if (refs[i].amount > inflow - claimed) revert ClaimExceedsInflow();
            claimed += refs[i].amount;
            _claims[key] = Claim(refs[i].amount, id);
        }

        uint256 day = block.timestamp / 1 days;
        if (day != opexDay) {
            opexDay = day;
            opexUsedToday = 0;
        }
        uint256 reserve = inflow * RESERVE_BPS / 10_000;
        uint256 opex = inflow * OPEX_BPS / 10_000;
        uint256 room = OPEX_PER_DAY - opexUsedToday;
        if (opex > room) opex = room;
        uint256 investFrom = investTotal;
        reservedUSDC += reserve;
        investTotal += inflow - reserve - opex;
        recordedBalance = balance - opex; // effects before the transfer (CEI)

        if (opex != 0) {
            opexUsedToday += opex;
            usdc.transfer(opexWallet, opex); // FiatToken reverts on failure; _checkOutflow checks the balance drop
            _checkOutflow(balance, opex);
        }
        emit Allocated(id, refs, inflow, opex, reserve, investFrom, investTotal);
        _checkInvariants();
    }

    // ---------------------------------------------------------------- buy

    function buy(address token, uint256 usdIn) external nonReentrant returns (uint256 received) {
        _onlyAgentOrOwner();
        uint256 price;
        {
            bytes4 reason;
            (reason, price) = _check(token, usdIn);
            if (reason != bytes4(0)) _revertWith(reason);
        }
        Route memory r = routes[token];
        uint256 expected = _expectedOut(token, usdIn, price);
        if (expected == 0) revert ZeroAmount(); // a feed this high buys nothing for usdIn; never swap for zero
        uint256 usdcBefore = usdc.balanceOf(address(this));
        uint256 tokenBefore = IERC20(token).balanceOf(address(this));

        // Effects before the swap (CEI): a callback during the swap already sees this buy as spent.
        uint256 spentFrom = spentTotal;
        spentTotal = spentFrom + usdIn;
        spent[token] += usdIn;
        recordedBalance -= usdIn;

        _swap(r, token, usdIn, expected * (10_000 - DEVIATION_BPS) / 10_000);
        _checkOutflow(usdcBefore, usdIn);
        received = _received(token, tokenBefore);
        if (received == 0) revert ZeroAmount();
        if (
            received * 10_000 < expected * (10_000 - DEVIATION_BPS)
                || received * 10_000 > expected * (10_000 + DEVIATION_BPS)
        ) revert Deviation();

        emit Purchased(token, _uiMultiplier(token), price, usdIn, received, spentFrom, spentTotal);
        _checkInvariants();
    }

    /// The error selector buy(token, usdIn) would revert with, or 0x00000000 if every check passes.
    /// Not covered: NotOwner (depends on the caller), Deviation and a zero fill (need the swap; preflight simulates it).
    function check(address token, uint256 usdIn) external view returns (bytes4 reason) {
        uint256 price;
        (reason, price) = _check(token, usdIn);
        if (reason == bytes4(0) && _expectedOut(token, usdIn, price) == 0) reason = ZeroAmount.selector;
    }

    // ---------------------------------------------------------------- owner

    /// Restrict-only: blocks buys of `token` until `until` (buys allowed again from timestamp == until).
    /// Moves no money and asserts no money invariant, so the owner can always halt buys.
    function setBlackout(address token, uint256 until) external {
        if (msg.sender != owner) revert NotOwner();
        blackoutUntil[token] = until;
        emit BlackoutSet(token, until);
    }

    // ---------------------------------------------------------------- views

    function tokens() external view returns (address[] memory) {
        return _tokens;
    }

    function claimOf(address authorizer, bytes32 nonce) external view returns (uint256 amount, uint256 allocationId) {
        Claim storage c = _claims[keccak256(abi.encode(authorizer, nonce))];
        return (c.amount, c.allocationId);
    }

    // ---------------------------------------------------------------- internal

    function _addRoute(
        address usdc_,
        address clFactory_,
        address token,
        address feed,
        address router,
        address pool,
        int24 tickSpacing
    ) private {
        if (
            token == address(0) || feed == address(0) || router == address(0) || pool == address(0)
                || routes[token].feed != address(0)
        ) revert BadConfig();
        // The pool comes from the pinned factory, never from the router; the router must swap through that factory.
        if (ICLFactory(clFactory_).getPool(usdc_, token, tickSpacing) != pool) revert BadConfig();
        if (ICLRouter(router).factory() != clFactory_) revert BadConfig();
        routes[token] = Route(feed, router, pool, tickSpacing, IFeed(feed).decimals(), IERC20(token).decimals());
        _tokens.push(token);
    }

    function _check(address token, uint256 usdIn) private view returns (bytes4, uint256) {
        Route storage r = routes[token];
        if (r.feed == address(0)) return (NotAllowed.selector, 0);
        if (block.timestamp < blackoutUntil[token]) return (Blackout.selector, 0);
        (, int256 answer,, uint256 updatedAt,) = IFeed(r.feed).latestRoundData();
        if (answer <= 0 || updatedAt > block.timestamp || block.timestamp - updatedAt > MAX_FEED_AGE) {
            return (StalePrice.selector, 0);
        }
        if (usdIn > investTotal - spentTotal) return (ExceedsBudget.selector, 0);
        if ((spent[token] + usdIn) * 10_000 > investTotal * CAP_BPS) return (CapExceeded.selector, 0);
        if (usdIn < MIN_BUY) return (BelowMinimum.selector, 0);
        return (bytes4(0), uint256(answer));
    }

    /// Raw tokens the feed says usdIn buys. The feed is USD per raw token, so never times the UI multiplier.
    function _expectedOut(address token, uint256 usdIn, uint256 price) private view returns (uint256) {
        Route storage r = routes[token];
        return usdIn * 10 ** (uint256(r.feedDecimals) + r.tokenDecimals) / (price * 1e6);
    }

    function _swap(Route memory r, address token, uint256 usdIn, uint256 minOut) private {
        usdc.approve(r.router, usdIn); // exactly usdIn; the router pulls all of it, so the allowance ends at 0
        ICLRouter(r.router).exactInputSingle(
            ICLRouter.ExactInputSingleParams(address(usdc), token, r.tickSpacing, address(this), block.timestamp, usdIn, minOut, 0)
        );
    }

    function _received(address token, uint256 balanceBefore) private view returns (uint256) {
        uint256 balanceAfter = IERC20(token).balanceOf(address(this));
        if (balanceAfter < balanceBefore) revert Deviation(); // never Panic(0x11)
        return balanceAfter - balanceBefore;
    }

    function _onlyAgentOrOwner() private view {
        if (msg.sender != owner && msg.sender != agent) revert NotOwner();
    }

    /// USDC must have fallen by exactly `amount`: a partial fill, an oversized pull or a refund reverts as Deviation.
    /// The direction is checked before subtracting, so a balance that went up is Deviation, not Panic(0x11).
    function _checkOutflow(uint256 balanceBefore, uint256 amount) private view {
        uint256 balanceAfter = usdc.balanceOf(address(this));
        if (balanceAfter > balanceBefore || balanceBefore - balanceAfter != amount) revert Deviation();
    }

    /// Event data only: a token whose uiMultiplier() reverts or answers badly logs 0 instead of blocking the buy.
    function _uiMultiplier(address token) private view returns (uint256 m) {
        (bool ok, bytes memory ret) = token.staticcall(abi.encodeCall(IERC8056.uiMultiplier, ()));
        if (ok && ret.length >= 32) m = abi.decode(ret, (uint256));
    }

    function _checkInvariants() private view {
        uint256 balance = usdc.balanceOf(address(this));
        assert(balance >= reservedUSDC);
        assert(balance >= recordedBalance && recordedBalance == reservedUSDC + investTotal - spentTotal);
    }

    function _revertWith(bytes4 reason) private pure {
        assembly {
            mstore(0, reason)
            revert(0, 4)
        }
    }
}
