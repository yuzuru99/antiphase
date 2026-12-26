// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";

/// @notice Minimal Chainlink AggregatorV3 interface.
interface IAggregatorV3 {
    function decimals() external view returns (uint8);
    function description() external view returns (string memory);
    function latestRoundData()
        external
        view
        returns (
            uint80 roundId,
            int256 answer,
            uint256 startedAt,
            uint256 updatedAt,
            uint80 answeredInRound
        );
}

/// @title AntiphasePriceOracle
/// @notice Normalizes a live Chainlink BNB/USD feed into a 1e6-scaled uint64 clearing price for FHE epoch netting.
/// @dev Enforces positive price, completed round, and staleness bounds. Optional testnet fallback is explicitly
///      surfaced via `isChainlinkLive = false` so callers always know whether Chainlink or fallback answered.
contract AntiphasePriceOracle is Ownable {
    uint8 public constant TARGET_DECIMALS = 6;

    IAggregatorV3 public feed;
    uint8 public feedDecimals;
    uint256 public maxStaleness;
    uint64 public fallbackPriceE6;
    uint256 public fallbackUpdatedAt;
    bool public allowFallbackWhenStale;

    error InvalidOraclePrice();
    error StaleOraclePrice(uint256 updatedAt, uint256 maxStaleness);
    error InvalidMaxStaleness();
    error InvalidFallbackPrice();

    event OracleConfigUpdated(
        address indexed feed,
        uint256 maxStaleness,
        uint64 fallbackPriceE6,
        bool allowFallbackWhenStale
    );

    constructor(
        address feed_,
        uint256 maxStaleness_,
        uint64 fallbackPriceE6_,
        bool allowFallbackWhenStale_
    ) Ownable(msg.sender) {
        if (maxStaleness_ == 0) revert InvalidMaxStaleness();
        feed = IAggregatorV3(feed_);
        feedDecimals = feed_ != address(0) ? IAggregatorV3(feed_).decimals() : TARGET_DECIMALS;
        maxStaleness = maxStaleness_;
        fallbackPriceE6 = fallbackPriceE6_;
        fallbackUpdatedAt = block.timestamp;
        allowFallbackWhenStale = allowFallbackWhenStale_;

        emit OracleConfigUpdated(feed_, maxStaleness_, fallbackPriceE6_, allowFallbackWhenStale_);
    }

    /// @notice Returns the current BNB/USD clearing price scaled by 1e6 (e.g., $463.43 -> 463_430_000).
    function getPriceE6() external view returns (uint64 priceE6, uint256 updatedAt, bool isChainlinkLive) {
        if (address(feed) != address(0)) {
            try feed.latestRoundData() returns (
                uint80 roundId,
                int256 answer,
                uint256,
                uint256 roundUpdatedAt,
                uint80 answeredInRound
            ) {
                bool validRound = answer > 0 && roundUpdatedAt > 0 && answeredInRound >= roundId;
                bool fresh = roundUpdatedAt <= block.timestamp + 60 && block.timestamp <= roundUpdatedAt + maxStaleness;

                if (validRound && fresh) {
                    uint256 scaled = _scaleToE6(uint256(answer), feedDecimals);
                    if (scaled > 0 && scaled <= type(uint64).max) {
                        return (uint64(scaled), roundUpdatedAt, true);
                    }
                }

                if (!allowFallbackWhenStale || fallbackPriceE6 == 0) {
                    if (!validRound) revert InvalidOraclePrice();
                    revert StaleOraclePrice(roundUpdatedAt, maxStaleness);
                }
            } catch {
                if (!allowFallbackWhenStale || fallbackPriceE6 == 0) {
                    revert InvalidOraclePrice();
                }
            }
        }

        if (fallbackPriceE6 == 0) revert InvalidOraclePrice();
        return (fallbackPriceE6, fallbackUpdatedAt, false);
    }

    /// @notice Updates staleness tolerance or testnet fallback price.
    function setOracleConfig(
        address feed_,
        uint256 maxStaleness_,
        uint64 fallbackPriceE6_,
        bool allowFallbackWhenStale_
    ) external onlyOwner {
        if (maxStaleness_ == 0) revert InvalidMaxStaleness();
        if (allowFallbackWhenStale_ && fallbackPriceE6_ == 0) revert InvalidFallbackPrice();
        feed = IAggregatorV3(feed_);
        feedDecimals = feed_ != address(0) ? IAggregatorV3(feed_).decimals() : TARGET_DECIMALS;
        maxStaleness = maxStaleness_;
        fallbackPriceE6 = fallbackPriceE6_;
        fallbackUpdatedAt = block.timestamp;
        allowFallbackWhenStale = allowFallbackWhenStale_;

        emit OracleConfigUpdated(feed_, maxStaleness_, fallbackPriceE6_, allowFallbackWhenStale_);
    }

    function _scaleToE6(uint256 raw, uint8 srcDecimals) private pure returns (uint256) {
        if (srcDecimals == TARGET_DECIMALS) return raw;
        if (srcDecimals > TARGET_DECIMALS) {
            return raw / (10 ** (srcDecimals - TARGET_DECIMALS));
        }
        return raw * (10 ** (TARGET_DECIMALS - srcDecimals));
    }
}
