// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {ZamaMultiChainConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {IERC20} from "@openzeppelin/contracts/interfaces/IERC20.sol";
import {ERC7984} from "@openzeppelin/confidential-contracts/token/ERC7984/ERC7984.sol";
import {ERC7984ERC20Wrapper} from "@openzeppelin/confidential-contracts/token/ERC7984/extensions/ERC7984ERC20Wrapper.sol";

/// @title ConfidentialWBNB
/// @notice Canonical OpenZeppelin ERC-7984 wrapper around WBNB with 6-decimal confidential precision (rate = 1e12).
/// @dev Inherits ZamaMultiChainConfig for zero-code-change deployment across local Anvil (31337),
///      BSC Testnet (97), and BSC Mainnet (56).
contract ConfidentialWBNB is ZamaMultiChainConfig, ERC7984ERC20Wrapper {
    constructor(IERC20 underlying_)
        ERC7984("Antiphase Confidential WBNB", "cWBNB", "")
        ERC7984ERC20Wrapper(underlying_)
    {}
}
