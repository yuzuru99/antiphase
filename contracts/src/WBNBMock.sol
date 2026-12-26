// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @title WBNBMock
/// @notice Testnet Wrapped BNB (18 decimals) supporting both native tBNB wrapping and capped faucet minting.
/// @dev Intended solely for BSC Testnet (Chain ID 97) demonstrations; mainnet uses canonical WBNB.
contract WBNBMock is ERC20 {
    uint256 public constant MAX_FAUCET_MINT = 100 ether;

    error FaucetCapExceeded(uint256 requested, uint256 maxAllowed);
    error NativeTransferFailed();

    event Deposit(address indexed account, uint256 amount);
    event Withdrawal(address indexed account, uint256 amount);

    constructor() ERC20("Wrapped BNB (Antiphase Testnet)", "WBNB") {}

    /// @notice Wraps native tBNB into WBNBMock 1:1.
    function deposit() public payable {
        _mint(msg.sender, msg.value);
        emit Deposit(msg.sender, msg.value);
    }

    /// @notice Unwraps WBNBMock back to native tBNB (when contract holds native tBNB).
    function withdraw(uint256 amount) external {
        _burn(msg.sender, amount);
        (bool ok,) = msg.sender.call{value: amount}("");
        if (!ok) revert NativeTransferFailed();
        emit Withdrawal(msg.sender, amount);
    }

    /// @notice Public testnet faucet mint (capped per call) so judges and users can test without spending tBNB.
    function mint(address to, uint256 amount) external {
        if (amount > MAX_FAUCET_MINT) revert FaucetCapExceeded(amount, MAX_FAUCET_MINT);
        _mint(to, amount);
    }

    receive() external payable {
        deposit();
    }
}
