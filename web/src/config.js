import { parseAbi } from "viem";

export const BSC_TESTNET_CHAIN_ID = 97;
export const BSC_TESTNET_HEX = "0x61";
export const BSC_TESTNET_RPC = "https://bsc-testnet-rpc.publicnode.com";
// Official endpoints (docs.bnbchain.org), all on port 443: many mobile networks block the older :8545 ones
export const BSC_TESTNET_BACKUP_RPCS = [
  "https://bsc-testnet-dataseed.bnbchain.org",
  "https://bsc-testnet.bnbchain.org",
  "https://bsc-prebsc-dataseed.bnbchain.org",
];
export const BSCSCAN_BASE = "https://testnet.bscscan.com";
export const SOURCIFY_REPO_BASE = "https://repo.sourcify.dev/contracts/full_match/97";

// Independently pinned v2.1 BSC Testnet release anchor (prevents manifest-substitution operator hijacking — Web H-01)
export const PINNED_RELEASE = Object.freeze({
  version: "2.1",
  chainId: 97,
  vault: "0x966724A9b77f0c327C6092168E3ee123FBC79F9C",
  reserve: "0x2d63617D71A39986D6cb109ef9ff7152fF184ab9",
  oracle: "0x5BCE5ecf370e581D328A5189EdE0Cde8C8c06016",
  cUSDC: "0xbD875FBC6048461f703691793049Da082CeF9e78",
  usdcMock: "0xF468c93b4F9c5Fc72698d0674B7C5c61ceD124DC",
  cWBNB: "0x27fe4C082877FCA62bF07082fe6d3f78946a9ca0",
  wbnbMock: "0xB1ff1fE50D3749a5Daa77C96D11589F0CA028cC4",
  chainlinkBnbUsd: "0x2514895c72f50D8bd4B4F9b1110F0D6bD2c97526",
});

export const MAX_UINT64 = (1n << 64n) - 1n;
export const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

export const EPOCH_STATUS_LABELS = ["Open", "Decrypting (KMS)", "Finalized", "Aborted (Refund)"];

export const ERC20_ABI = parseAbi([
  "function mint(address to, uint256 amount) external",
  "function approve(address spender, uint256 amount) external returns (bool)",
  "function balanceOf(address account) external view returns (uint256)",
  "function allowance(address owner, address spender) external view returns (uint256)",
]);

export const WRAPPER_ABI = parseAbi([
  "function underlying() external view returns (address)",
  "function wrap(address to, uint256 amount) external returns (bytes32)",
  "function setOperator(address operator, uint48 until) external",
  "function isOperator(address holder, address spender) external view returns (bool)",
  "function confidentialBalanceOf(address account) external view returns (bytes32)",
  "function decimals() external view returns (uint8)",
]);

export const ORACLE_ABI = parseAbi([
  "function feed() external view returns (address)",
  "function getPriceE6() external view returns (uint64 priceE6, uint256 updatedAt, bool isChainlinkLive)",
  "function tryGetPriceE6() external view returns (bool ok, uint64 priceE6, uint256 updatedAt)",
  "function maxStaleness() external view returns (uint256)",
]);

export const RESERVE_ABI = parseAbi([
  "function vault() external view returns (address)",
  "function owner() external view returns (address)",
  "function availableUsdc() external view returns (uint64)",
  "function availableWbnb() external view returns (uint64)",
  "function settledResidualEpochs() external view returns (uint256)",
  "function cumulativeUsdcSupplied() external view returns (uint256)",
  "function cumulativeWbnbSupplied() external view returns (uint256)",
  "function withdrawDelay() external view returns (uint48)",
]);

// Custom errors, so a refused transaction can be explained before the wallet opens
export const ERROR_ABI = parseAbi([
  "error AlreadyClaimed(uint256 epochId, address trader)",
  "error DecryptTimeoutNotReached(uint256 epochId, uint48 unlockAt)",
  "error EpochNotDecrypting(uint256 epochId)",
  "error EpochNotOpen(uint256 epochId)",
  "error EpochNotSettled(uint256 epochId)",
  "error EpochStillOpen(uint256 epochId, uint48 closesAt)",
  "error EpochSubmissionWindowClosed(uint256 epochId, uint48 closesAt)",
  "error InsufficientReserveUsdc(uint64 required, uint64 available)",
  "error InsufficientReserveWbnb(uint64 required, uint64 available)",
  "error InvalidEpoch(uint256 epochId)",
  "error InvalidOraclePrice()",
  "error InvalidSliceCount(uint16 totalSlices)",
  "error InvalidStartEpoch(uint256 startEpochId, uint256 currentEpochId)",
  "error NoPositionInEpoch(uint256 epochId, address trader)",
  "error NotScheduleOwner(uint256 scheduleId)",
  "error OracleIsLive()",
  "error OracleNotLive()",
  "error ScheduleNotActive(uint256 scheduleId)",
  "error SliceNotDueYet(uint256 scheduleId, uint256 nextEpochId, uint256 currentEpochId)",
  "error StaleOraclePrice(uint256 updatedAt, uint256 maxStaleness)",
]);

export const VAULT_ABI = parseAbi([
  "function owner() external view returns (address)",
  "function cUSDC() external view returns (address)",
  "function cWBNB() external view returns (address)",
  "function oracle() external view returns (address)",
  "function reserve() external view returns (address)",
  "function currentEpochId() external view returns (uint256)",
  "function epochDuration() external view returns (uint32)",
  "function minActiveQuorum() external view returns (uint32)",
  "function minActiveBuyUsdc() external view returns (uint64)",
  "function minActiveSellWbnb() external view returns (uint64)",
  "function nextScheduleId() external view returns (uint256)",
  "function decryptingEpochCount() external view returns (uint256)",
  "function hasActiveOpenSubmissions() external view returns (bool)",
  "function getEpochSummary(uint256 epochId) external view returns (uint8 status, uint48 openedAt, uint48 closesAt, uint48 closedAt, uint64 clearingPriceE6, uint32 submissionCount, uint32 epochMinQuorum, bool quorumMet, uint64 clearedNetWbnb, uint64 clearedNetUsdc, uint64 reserveUsdcPaid, uint64 reserveWbnbPaid)",
  "function getEpochThresholds(uint256 epochId) external view returns (uint64 epochMinBuyUsdc, uint64 epochMinSellWbnb)",
  "function getEpochCiphertexts(uint256 epochId) external view returns (bytes32 totalBuyUsdc, bytes32 totalSellWbnb, bytes32 activeOrderCount, bytes32 quorumMetHandle, bytes32 netWbnbFromReserveHandle, bytes32 netUsdcFromReserveHandle)",
  "function getEpochDecryptHandles(uint256 epochId) external view returns (bytes32[3])",
  "function getPositionHandles(uint256 epochId, address trader) external view returns (bool initialized, bool claimed, bytes32 buyUsdcHandle, bytes32 sellWbnbHandle, bytes32 claimedUsdcHandle, bytes32 claimedWbnbHandle)",
  "function schedules(uint256 scheduleId) external view returns (address owner, bool active, uint16 totalSlices, uint16 slicesExecuted, uint256 nextEpochId, bytes32 sliceBuyUsdc, bytes32 sliceSellWbnb, bytes32 remainingBuyUsdc, bytes32 remainingSellWbnb)",
  "function auditGranted(uint256 epochId, address trader, address auditor) external view returns (bool)",
  "function isAuditAccessCurrent(uint256 epochId, address trader, address auditor) external view returns (bool)",
  "function submitIntent(uint256 epochId, bytes32 encBuyUsdc, bytes32 encSellWbnb, bytes inputProof) external",
  "function createSchedule(bytes32 encSliceBuyUsdc, bytes32 encSliceSellWbnb, bytes inputProof, uint16 totalSlices, uint256 startEpochId) external returns (uint256)",
  "function executeScheduleSlice(uint256 scheduleId) external",
  "function cancelSchedule(uint256 scheduleId) external",
  "function closeEpoch(uint256 epochId) external",
  "function abortEpochOnStaleOracle(uint256 epochId) external",
  "function finalizeEpoch(uint256 epochId, bytes abiEncodedCleartexts, bytes decryptionProof) external",
  "function abortStaleEpoch(uint256 epochId) external",
  "function claim(uint256 epochId) external",
  "function grantAuditAccess(uint256 epochId, address auditor) external",
]);

export function shortHex(hex, head = 8, tail = 6) {
  if (!hex || typeof hex !== "string") return "—";
  if (hex.length <= head + tail + 3) return hex;
  return `${hex.slice(0, head)}…${hex.slice(-tail)}`;
}

export function isZeroHandle(h) {
  return !h || /^0x0+$/.test(h);
}

export function isHexAddress(v) {
  return typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v);
}

export function isNonZeroAddress(v) {
  return isHexAddress(v) && v.toLowerCase() !== ZERO_ADDRESS;
}

export function isTxHash(v) {
  return typeof v === "string" && /^0x[0-9a-fA-F]{64}$/.test(v);
}

export function escHtml(str) {
  return String(str ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/**
 * Exact decimal string to 1e6-scaled BigInt parser (zero floating-point rounding drift).
 * Rejects scientific notation, negative values, >6 decimal places, or overflow past uint64.
 */
export function parseUnits6(raw) {
  const s = String(raw ?? "").trim();
  if (!/^\d+(?:\.\d{0,6})?$/.test(s)) {
    throw new Error("Enter a valid non-negative number with up to 6 decimals.");
  }
  const [intPart, fracPart = ""] = s.split(".");
  const paddedFrac = (fracPart + "000000").slice(0, 6);
  const val = BigInt(intPart) * 1_000_000n + BigInt(paddedFrac);
  if (val > MAX_UINT64) {
    throw new Error("Amount exceeds uint64 confidential token limit.");
  }
  return val;
}

/**
 * Exact BigInt-safe 1e6 formatter (no Number precision loss).
 */
export function fmtE6(val, digits = 2) {
  let bi;
  try {
    bi = typeof val === "bigint" ? val : BigInt(Math.trunc(Number(val || 0)));
  } catch {
    return "0";
  }
  const neg = bi < 0n;
  const abs = neg ? -bi : bi;
  const intPart = abs / 1_000_000n;
  const fracRaw = (abs % 1_000_000n).toString().padStart(6, "0");
  const intStr = intPart.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  if (digits <= 0) return `${neg ? "-" : ""}${intStr}`;
  const d = Math.min(6, digits);
  return `${neg ? "-" : ""}${intStr}.${fracRaw.slice(0, d)}`;
}
