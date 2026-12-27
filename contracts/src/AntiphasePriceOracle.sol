// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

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
/// @notice Ownerless, immutable Chainlink BNB/USD normalizer producing 1e6-scaled uint64 clearing prices.
/// @dev Enforces positive price, completed round, and strict freshness bounds (<= 1 hour). Never falls back to
///      hardcoded or admin-set prices during batch settlement.
contract AntiphasePriceOracle {
    uint8 public constant TARGET_DECIMALS = 6;
    uint256 public constant MIN_STALENESS = 60;
    uint256 public constant MAX_ALLOWED_STALENESS = 1 hours;

    IAggregatorV3 public immutable feed;
    uint8 public immutable feedDecimals;
    uint256 public immutable maxStaleness;

    error InvalidFeedAddress();
    error InvalidMaxStaleness(uint256 provided, uint256 minAllowed, uint256 maxAllowed);
    error InvalidOraclePrice();
    error StaleOraclePrice(uint256 updatedAt, uint256 maxStaleness);

    constructor(address feed_, uint256 maxStaleness_) {
        if (feed_ == address(0)) revert InvalidFeedAddress();
        if (maxStaleness_ < MIN_STALENESS || maxStaleness_ > MAX_ALLOWED_STALENESS) {
            revert InvalidMaxStaleness(maxStaleness_, MIN_STALENESS, MAX_ALLOWED_STALENESS);
        }
        feed = IAggregatorV3(feed_);
        feedDecimals = IAggregatorV3(feed_).decimals();
        maxStaleness = maxStaleness_;
    }

    /// @notice Returns the live Chainlink BNB/USD clearing price scaled by 1e6 (e.g., $466.20 -> 466_200_000).
    /// @dev Always reverts if the feed is invalid, incomplete, or older than `maxStaleness`.
    function getPriceE6() external view returns (uint64 priceE6, uint256 updatedAt, bool isChainlinkLive) {
        (bool ok, uint64 scaled, uint256 roundUpdatedAt, bool wasStale) = _readFeed();
        if (!ok) {
            if (wasStale) revert StaleOraclePrice(roundUpdatedAt, maxStaleness);
            revert InvalidOraclePrice();
        }
        return (scaled, roundUpdatedAt, true);
    }

    /// @notice Non-reverting price check used by AntiphaseVault's stale-oracle epoch abort escape hatch.
    function tryGetPriceE6() external view returns (bool ok, uint64 priceE6, uint256 updatedAt) {
        (ok, priceE6, updatedAt,) = _readFeed();
    }

    function _readFeed() private view returns (bool ok, uint64 priceE6, uint256 roundUpdatedAt, bool wasStale) {
        try feed.latestRoundData() returns (
            uint80 roundId,
            int256 answer,
            uint256,
            uint256 updatedAt_,
            uint80 answeredInRound
        ) {
            roundUpdatedAt = updatedAt_;
            bool validRound = answer > 0 && updatedAt_ > 0 && answeredInRound >= roundId;
            if (!validRound) return (false, 0, updatedAt_, false);

            bool fresh = updatedAt_ <= block.timestamp + 60 && block.timestamp <= updatedAt_ + maxStaleness;
            if (!fresh) return (false, 0, updatedAt_, true);

            uint256 scaled = _scaleToE6(uint256(answer), feedDecimals);
            if (scaled == 0 || scaled > type(uint64).max) return (false, 0, updatedAt_, false);

            return (true, uint64(scaled), updatedAt_, false);
        } catch {
            return (false, 0, 0, false);
        }
    }

    function _scaleToE6(uint256 raw, uint8 srcDecimals) private pure returns (uint256) {
        if (srcDecimals == TARGET_DECIMALS) return raw;
        if (srcDecimals > TARGET_DECIMALS) {
            return raw / (10 ** (srcDecimals - TARGET_DECIMALS));
        }
        return raw * (10 ** (TARGET_DECIMALS - srcDecimals));
    }
}
