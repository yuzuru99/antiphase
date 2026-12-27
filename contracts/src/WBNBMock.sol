// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @title WBNBMock
/// @notice Faucet-only testnet Wrapped BNB (18 decimals) for BSC Testnet (Chain ID 97) demonstrations.
/// @dev Intentionally separated from native tBNB deposits/redemptions so faucet units never share a native pool.
///      Mainnet deployments wrap canonical WBNB directly.
contract WBNBMock is ERC20 {
    uint256 public constant MAX_FAUCET_MINT = 100 ether;

    error FaucetCapExceeded(uint256 requested, uint256 maxAllowed);

    constructor() ERC20("Wrapped BNB (Antiphase Testnet)", "WBNB") {}

    /// @notice Public testnet faucet mint (capped per call) so judges and users can test without spending tBNB.
    function mint(address to, uint256 amount) external {
        if (amount > MAX_FAUCET_MINT) revert FaucetCapExceeded(amount, MAX_FAUCET_MINT);
        _mint(to, amount);
    }
}
