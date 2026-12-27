// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {IERC20} from "@openzeppelin/contracts/interfaces/IERC20.sol";
import {IERC7984ERC20Wrapper} from "@openzeppelin/confidential-contracts/interfaces/IERC7984ERC20Wrapper.sol";
import {WBNBMock} from "../src/WBNBMock.sol";
import {ConfidentialWBNB} from "../src/ConfidentialWBNB.sol";
import {AntiphasePriceOracle} from "../src/AntiphasePriceOracle.sol";
import {AntiphaseReserve} from "../src/AntiphaseReserve.sol";
import {AntiphaseVault} from "../src/AntiphaseVault.sol";

interface IMintableERC20 is IERC20 {
    function mint(address to, uint256 amount) external;
}

/// @title DeployAntiphase
/// @notice Deploys Antiphase v2.1 to BSC Testnet (Chain ID 97) wired to Zama's official cUSDCMock and Chainlink's
///         live BNB/USD oracle (ownerless immutable <=1h freshness), binds Reserve once with an on-chain enforced 24h
///         withdraw timelock, seeds Reserve liquidity, transfers or renounces admin ownership, and writes deployment JSON.
contract DeployAntiphase is Script {
    // Verified live BSC Testnet (Chain ID 97) official infrastructure
    address public constant ZAMA_CUSDC_MOCK = 0xbD875FBC6048461f703691793049Da082CeF9e78;
    address public constant ZAMA_USDC_MOCK = 0xF468c93b4F9c5Fc72698d0674B7C5c61ceD124DC;
    address public constant CHAINLINK_BNB_USD = 0x2514895c72f50D8bd4B4F9b1110F0D6bD2c97526;

    // Hardened v2.1 testnet parameters
    uint32 public constant TESTNET_EPOCH_DURATION = 90;
    uint32 public constant MIN_ACTIVE_QUORUM = 2;
    uint64 public constant MIN_ACTIVE_BUY_USDC = 10_000_000; // $10 cUSDC minimum active commitment
    uint64 public constant MIN_ACTIVE_SELL_WBNB = 20_000; // 0.02 cWBNB (~$10) minimum active commitment
    uint256 public constant ORACLE_MAX_STALENESS = 1 hours;
    uint48 public constant RESERVE_WITHDRAW_DELAY = 24 hours;

    function run() external {
        require(block.chainid == 97, "DeployAntiphase targets BSC Testnet (Chain ID 97)");

        uint256 deployerPk = vm.envUint("DEPLOYER_PK");
        address deployer = vm.addr(deployerPk);
        address existingWbnb = vm.envOr("EXISTING_WBNB", address(0));
        address existingCWbnb = vm.envOr("EXISTING_CWBNB", address(0));
        address existingOracle = vm.envOr("EXISTING_ORACLE", address(0));
        address ownerHandoff = vm.envOr("OWNER_ADDRESS", address(0));
        bool renounceOwner = vm.envOr("RENOUNCE_OWNERSHIP", true);

        console2.log("Deploying Antiphase v2.1 to chainId:", block.chainid);
        console2.log("Deployer:", deployer);

        vm.startBroadcast(deployerPk);

        // 1. Reuse Sourcify-verified faucet-only WBNBMock + Canonical OZ ERC-7984 ConfidentialWBNB or deploy fresh
        WBNBMock wbnb = existingWbnb != address(0) ? WBNBMock(existingWbnb) : new WBNBMock();
        ConfidentialWBNB cWBNB = existingCWbnb != address(0)
            ? ConfidentialWBNB(existingCWbnb)
            : new ConfidentialWBNB(wbnb);

        // 2. Reuse ownerless immutable Chainlink BNB/USD Oracle or deploy fresh
        AntiphasePriceOracle oracle = existingOracle != address(0)
            ? AntiphasePriceOracle(existingOracle)
            : new AntiphasePriceOracle(CHAINLINK_BNB_USD, ORACLE_MAX_STALENESS);

        // 3. Deploy AntiphaseReserve (enforced >=24h withdraw timelock + open-epoch gate) & AntiphaseVault (v2.1)
        AntiphaseReserve reserve = new AntiphaseReserve(ZAMA_CUSDC_MOCK, address(cWBNB), RESERVE_WITHDRAW_DELAY);
        AntiphaseVault vault = new AntiphaseVault(
            ZAMA_CUSDC_MOCK,
            address(cWBNB),
            address(oracle),
            address(reserve),
            TESTNET_EPOCH_DURATION,
            MIN_ACTIVE_QUORUM,
            MIN_ACTIVE_BUY_USDC,
            MIN_ACTIVE_SELL_WBNB
        );
        reserve.bindVault(address(vault));

        // 4. Seed AntiphaseReserve with 100,000 cUSDC + 200 cWBNB using exact approvals
        IMintableERC20(ZAMA_USDC_MOCK).mint(deployer, 100_000_000_000); // 100,000 USDC (6 dec)
        wbnb.mint(deployer, 100 ether);
        wbnb.mint(deployer, 100 ether);

        IERC20(ZAMA_USDC_MOCK).approve(address(reserve), 100_000_000_000);
        wbnb.approve(address(reserve), 200 ether);
        reserve.seedLiquidity(100_000_000_000, 200 ether);

        // 5. Initialize Vault's zero ERC-7984 handles on both tokens for constant-path gas/HCU parity
        IERC7984ERC20Wrapper(ZAMA_CUSDC_MOCK).wrap(address(vault), 0);
        cWBNB.wrap(address(vault), 0);

        // 6. Eliminate single-EOA centralization: hand off ownership to multisig (Ownable2Step) or renounce permanently
        if (ownerHandoff != address(0) && ownerHandoff != deployer) {
            vault.transferOwnership(ownerHandoff);
            reserve.transferOwnership(ownerHandoff);
        } else if (renounceOwner) {
            vault.renounceOwnership();
            reserve.renounceOwnership();
        }

        vm.stopBroadcast();

        console2.log("WBNBMock:", address(wbnb));
        console2.log("ConfidentialWBNB (cWBNB):", address(cWBNB));
        console2.log("AntiphasePriceOracle:", address(oracle));
        console2.log("AntiphaseReserve:", address(reserve));
        console2.log("AntiphaseVault:", address(vault));
        console2.log("Vault owner after deploy:", vault.owner());
        console2.log("Reserve owner after deploy:", reserve.owner());

        string memory root = "deploy";
        vm.serializeUint(root, "chainId", block.chainid);
        vm.serializeAddress(root, "deployer", deployer);
        vm.serializeAddress(root, "usdcMock", ZAMA_USDC_MOCK);
        vm.serializeAddress(root, "cUSDC", ZAMA_CUSDC_MOCK);
        vm.serializeAddress(root, "wbnbMock", address(wbnb));
        vm.serializeAddress(root, "cWBNB", address(cWBNB));
        vm.serializeAddress(root, "chainlinkBnbUsd", CHAINLINK_BNB_USD);
        vm.serializeAddress(root, "oracle", address(oracle));
        vm.serializeAddress(root, "reserve", address(reserve));
        vm.serializeAddress(root, "vaultOwner", vault.owner());
        vm.serializeAddress(root, "reserveOwner", reserve.owner());
        string memory json = vm.serializeAddress(root, "vault", address(vault));
        vm.writeJson(json, "./deployments/bsc-testnet.json");
    }
}
