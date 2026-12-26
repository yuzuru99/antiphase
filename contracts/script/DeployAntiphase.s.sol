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
/// @notice Deploys the Antiphase protocol stack to BSC Testnet (Chain ID 97) wired to Zama's official
///         cUSDCMock and Chainlink's live BNB/USD oracle, seeds Reserve liquidity, and writes deployment JSON.
contract DeployAntiphase is Script {
    // Verified live BSC Testnet (Chain ID 97) official infrastructure
    address public constant ZAMA_CUSDC_MOCK = 0xbD875FBC6048461f703691793049Da082CeF9e78;
    address public constant ZAMA_USDC_MOCK = 0xF468c93b4F9c5Fc72698d0674B7C5c61ceD124DC;
    address public constant CHAINLINK_BNB_USD = 0x2514895c72f50D8bd4B4F9b1110F0D6bD2c97526;

    // 45s testnet epochs for crisp judge UX; minActiveQuorum = 2 distinct non-zero participants
    uint32 public constant TESTNET_EPOCH_DURATION = 45;
    uint32 public constant MIN_ACTIVE_QUORUM = 2;

    function run() external {
        uint256 deployerPk = vm.envUint("DEPLOYER_PK");
        address deployer = vm.addr(deployerPk);

        console2.log("Deploying Antiphase to chainId:", block.chainid);
        console2.log("Deployer:", deployer);

        vm.startBroadcast(deployerPk);

        // 1. Deploy WBNBMock + Canonical OZ ERC-7984 ConfidentialWBNB (6 decimals, rate = 1e12)
        WBNBMock wbnb = new WBNBMock();
        ConfidentialWBNB cWBNB = new ConfidentialWBNB(wbnb);

        // 2. Deploy Chainlink BNB/USD Oracle (24h testnet staleness guard, live Chainlink primary)
        AntiphasePriceOracle oracle = new AntiphasePriceOracle(
            CHAINLINK_BNB_USD,
            24 hours,
            463_430_000,
            true
        );

        // 3. Deploy AntiphaseReserve & AntiphaseVault
        AntiphaseReserve reserve = new AntiphaseReserve(ZAMA_CUSDC_MOCK, address(cWBNB));
        AntiphaseVault vault = new AntiphaseVault(
            ZAMA_CUSDC_MOCK,
            address(cWBNB),
            address(oracle),
            address(reserve),
            TESTNET_EPOCH_DURATION,
            MIN_ACTIVE_QUORUM
        );
        reserve.setVault(address(vault));

        // 4. Seed AntiphaseReserve with 100,000 cUSDC + 200 cWBNB for post-netting residual fills
        IMintableERC20(ZAMA_USDC_MOCK).mint(deployer, 100_000_000_000); // 100,000 USDC (6 dec)
        wbnb.mint(deployer, 100 ether);
        wbnb.mint(deployer, 100 ether);

        IERC20(ZAMA_USDC_MOCK).approve(address(reserve), type(uint256).max);
        wbnb.approve(address(reserve), type(uint256).max);
        reserve.seedLiquidity(100_000_000_000, 200 ether);

        // 5. Initialize Vault's zero ERC-7984 handles on both tokens for constant-path gas/HCU parity
        IERC7984ERC20Wrapper(ZAMA_CUSDC_MOCK).wrap(address(vault), 0);
        cWBNB.wrap(address(vault), 0);

        vm.stopBroadcast();

        console2.log("WBNBMock:", address(wbnb));
        console2.log("ConfidentialWBNB (cWBNB):", address(cWBNB));
        console2.log("AntiphasePriceOracle:", address(oracle));
        console2.log("AntiphaseReserve:", address(reserve));
        console2.log("AntiphaseVault:", address(vault));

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
        string memory json = vm.serializeAddress(root, "vault", address(vault));
        vm.writeJson(json, "./deployments/bsc-testnet.json");
    }
}
