// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

interface IClaimable {
    function claim() external;
}

/**
 * @title ReentrantToken
 * @notice Adversarial ERC-20 attempting to re-enter InvoiceEscrow.claim() during transfer.
 */
contract ReentrantToken is ERC20 {
    address public escrowTarget;
    bool public attackArmed;
    uint256 public reenterAttempts;

    constructor() ERC20("Evil", "EVL") {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function armAttack(address _target) external {
        escrowTarget = _target;
        attackArmed = true;
    }

    function _update(address from, address to, uint256 value) internal override {
        super._update(from, to, value);
        if (attackArmed && from == escrowTarget && reenterAttempts == 0) {
            reenterAttempts++;
            attackArmed = false;
            try IClaimable(escrowTarget).claim() {
                revert("Reentrancy succeeded!");
            } catch {
                // Expected: ReentrancyGuard blocked it
            }
        }
    }
}
