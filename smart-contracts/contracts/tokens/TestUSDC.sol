// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Permit.sol";
import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";

/**
 * @title TestUSDC
 * @notice Sepolia demo stablecoin (6 decimals) with strict role-gated minting.
 * @dev Minting is strictly for initial vault liquidity seeding and optional
 *      rate-limited testnet faucet calls — NEVER invoked inside withdrawal/off-ramp logic.
 *      Set USDC_MODE=circle to switch seamlessly to official Circle Sepolia USDC
 *      (0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238).
 */
contract TestUSDC is ERC20, ERC20Permit, AccessControl {
    bytes32 public constant MINTER_ROLE = keccak256("MINTER_ROLE");
    uint8 private constant DECIMALS = 6;

    uint256 public constant FAUCET_MAX_AMOUNT = 1_000 * 10 ** DECIMALS; // 1,000 USDC
    uint256 public constant FAUCET_COOLDOWN = 1 hours;
    bool public faucetEnabled;

    mapping(address => uint256) public lastFaucetClaim;

    error FaucetDisabled();
    error FaucetAmountExceeded(uint256 requested, uint256 maxAllowed);
    error FaucetCooldownActive(uint256 nextClaimAt);
    error ZeroAddress();

    event FaucetToggled(bool enabled);
    event FaucetClaimed(address indexed recipient, uint256 amount);

    constructor(address admin, bool _faucetEnabled)
        ERC20("Invisible USD Coin (Test)", "tUSDC")
        ERC20Permit("Invisible USD Coin (Test)")
    {
        if (admin == address(0)) revert ZeroAddress();
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _grantRole(MINTER_ROLE, admin);
        faucetEnabled = _faucetEnabled;
    }

    function decimals() public pure override returns (uint8) {
        return DECIMALS;
    }

    function mint(address to, uint256 amount) external onlyRole(MINTER_ROLE) {
        if (to == address(0)) revert ZeroAddress();
        _mint(to, amount);
    }

    function setFaucetEnabled(bool enabled) external onlyRole(DEFAULT_ADMIN_ROLE) {
        faucetEnabled = enabled;
        emit FaucetToggled(enabled);
    }

    function faucet(address to, uint256 amount) external {
        if (!faucetEnabled) revert FaucetDisabled();
        if (to == address(0)) revert ZeroAddress();
        if (amount == 0 || amount > FAUCET_MAX_AMOUNT) {
            revert FaucetAmountExceeded(amount, FAUCET_MAX_AMOUNT);
        }
        uint256 nextAllowed = lastFaucetClaim[msg.sender] + FAUCET_COOLDOWN;
        if (lastFaucetClaim[msg.sender] != 0 && block.timestamp < nextAllowed) {
            revert FaucetCooldownActive(nextAllowed);
        }
        lastFaucetClaim[msg.sender] = block.timestamp;
        _mint(to, amount);
        emit FaucetClaimed(to, amount);
    }
}
