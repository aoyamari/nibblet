// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

interface IERC20Minimal {
    function transfer(address to, uint256 amount) external returns (bool);
}

/// @notice P3 probe: a contract used as the x402 `payTo`. It only proves that an x402
/// settlement lands USDC in a contract, and lets the deployer sweep the test funds back.
/// Base Sepolia only. Not the vault.
contract VaultProbe {
    error NotOwner();
    error TransferFailed();

    event Swept(address indexed token, address indexed to, uint256 amount);

    address public immutable owner;

    constructor() {
        owner = msg.sender;
    }

    function sweep(address token, address to, uint256 amount) external {
        if (msg.sender != owner) revert NotOwner();
        if (!IERC20Minimal(token).transfer(to, amount)) revert TransferFailed();
        emit Swept(token, to, amount);
    }
}
