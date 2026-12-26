import { parseAbi } from "viem";

export const BSC_TESTNET_CHAIN_ID = 97;
export const BSC_TESTNET_HEX = "0x61";
export const BSC_TESTNET_RPC = "https://bsc-testnet-rpc.publicnode.com";
export const BSCSCAN_BASE = "https://testnet.bscscan.com";
export const SOURCIFY_REPO_BASE = "https://repo.sourcify.dev/contracts/full_match/97";

export const EPOCH_STATUS_LABELS = ["Open", "Decrypting (KMS)", "Finalized", "Aborted (Refund)"];

export const ERC20_ABI = parseAbi([
  "function mint(address to, uint256 amount) external",
  "function approve(address spender, uint256 amount) external returns (bool)",
  "function balanceOf(address account) external view returns (uint256)",
  "function allowance(address owner, address spender) external view returns (uint256)",
]);

export const WRAPPER_ABI = parseAbi([
  "function wrap(address to, uint256 amount) external returns (bytes32)",
  "function setOperator(address operator, uint48 until) external",
  "function isOperator(address holder, address spender) external view returns (bool)",
  "function confidentialBalanceOf(address account) external view returns (bytes32)",
  "function decimals() external view returns (uint8)",
]);

export const ORACLE_ABI = parseAbi([
  "function getPriceE6() external view returns (uint64 priceE6, uint256 updatedAt, bool isChainlinkLive)",
]);

export const RESERVE_ABI = parseAbi([
  "function availableUsdc() external view returns (uint64)",
  "function availableWbnb() external view returns (uint64)",
  "function settledResidualEpochs() external view returns (uint256)",
  "function cumulativeUsdcSupplied() external view returns (uint256)",
  "function cumulativeWbnbSupplied() external view returns (uint256)",
]);

export const VAULT_ABI = parseAbi([
  "function currentEpochId() external view returns (uint256)",
  "function epochDuration() external view returns (uint32)",
  "function minActiveQuorum() external view returns (uint32)",
  "function nextScheduleId() external view returns (uint256)",
  "function getEpochSummary(uint256 epochId) external view returns (uint8 status, uint48 openedAt, uint48 closesAt, uint48 closedAt, uint64 clearingPriceE6, uint32 submissionCount, uint32 epochMinQuorum, bool quorumMet, uint64 clearedNetWbnb, uint64 clearedNetUsdc, uint64 reserveUsdcPaid, uint64 reserveWbnbPaid)",
  "function getEpochCiphertexts(uint256 epochId) external view returns (bytes32 totalBuyUsdc, bytes32 totalSellWbnb, bytes32 activeOrderCount, bytes32 quorumMetHandle, bytes32 netWbnbFromReserveHandle, bytes32 netUsdcFromReserveHandle)",
  "function getEpochDecryptHandles(uint256 epochId) external view returns (bytes32[3])",
  "function getPositionHandles(uint256 epochId, address trader) external view returns (bool initialized, bool claimed, bytes32 buyUsdcHandle, bytes32 sellWbnbHandle, bytes32 claimedUsdcHandle, bytes32 claimedWbnbHandle)",
  "function schedules(uint256 scheduleId) external view returns (address owner, bool active, uint16 totalSlices, uint16 slicesExecuted, uint256 nextEpochId, bytes32 sliceBuyUsdc, bytes32 sliceSellWbnb, bytes32 remainingBuyUsdc, bytes32 remainingSellWbnb)",
  "function auditGranted(uint256 epochId, address trader, address auditor) external view returns (bool)",
  "function submitIntent(uint256 epochId, bytes32 encBuyUsdc, bytes32 encSellWbnb, bytes inputProof) external",
  "function createSchedule(bytes32 encSliceBuyUsdc, bytes32 encSliceSellWbnb, bytes inputProof, uint16 totalSlices, uint256 startEpochId) external returns (uint256)",
  "function executeScheduleSlice(uint256 scheduleId) external",
  "function cancelSchedule(uint256 scheduleId) external",
  "function closeEpoch(uint256 epochId) external",
  "function finalizeEpoch(uint256 epochId, bytes abiEncodedCleartexts, bytes decryptionProof) external",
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

export function fmtE6(val, digits = 2) {
  const num = Number(val) / 1e6;
  return num.toLocaleString("en-US", {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
}
