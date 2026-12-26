# Antiphase

**Confidential FHE CoW Batch TWAP / DCA Vault on BNB Smart Chain**  
*Opposing encrypted BUY and SELL waves cancel homomorphically inside Zama FHEVM before touching public liquidity.*

[![Chain](https://img.shields.io/badge/BNB%20Smart%20Chain-Testnet%20(97)-e2a93b)](#verified-bsc-testnet-contracts-chain-id-97)
[![Zama FHEVM](https://img.shields.io/badge/Zama-FHEVM%20%2B%20ERC--7984-3ec9a7)](#architecture)
[![Sourcify](https://img.shields.io/badge/Sourcify-5%2F5%20Exact%20Match-3ec9a7)](#verified-bsc-testnet-contracts-chain-id-97)
[![License: MIT](https://img.shields.io/badge/License-MIT-9299a3)](#)

> Built for the **BNB Privacy Hackathon — Zama Confidential Onchain Finance Track**.  
> Uses **`ZamaMultiChainConfig`** (zero hardcoded coprocessor addresses) and official Zama **`cUSDCMock`** + live **Chainlink `BNB/USD`** — zero contract code changes required for BSC Mainnet (Chain ID 56).

---

## 1. The Problem: Public TWAP & DCA Is Predictable Alpha for MEV Bots

DAOs, treasuries, funds, and active traders split large orders into TWAP / DCA slices to minimize AMM price impact. On transparent chains, splitting an order creates a repeating, predictable signature:
- Block-by-block direction and slice cadence leak immediately on explorers and mempools.
- Searchers front-run upcoming slices and sandwich every execution leg.
- Two opposing treasuries (one DCA-buying BNB, another DCA-selling BNB) both pay AMM fees and slippage instead of netting against each other.

## 2. How Antiphase Solves It (Only Possible with Shared Encrypted State / FHE)

Zero-knowledge proofs can hide a single user's private state, but they cannot homomorphically aggregate and net **multiple mutually distrusting users' encrypted order flows** inside a single shared contract state without an off-chain trusted coordinator.

**Antiphase** runs the entire batch-clearing and TWAP/DCA engine directly on-chain inside **Zama FHEVM** over **OpenZeppelin ERC-7984** confidential tokens (`cUSDC` & `cWBNB`):

```mermaid
flowchart LR
    A["Traders / DAOs<br/>BUY · SELL · DECOY (0,0)<br/>or Multi-Epoch TWAP"] -->|"@zama-fhe/sdk ZKPoK<br/>Dual ERC-7984 pull"| B["AntiphaseVault<br/>Encrypted Epoch Accumulators<br/>totalBuyUsdc, totalSellWbnb,<br/>activeOrderCount"]
    B -->|"closeEpoch()<br/>Chainlink BNB/USD midpoint"| C["Homomorphic CoW Netting<br/>+ Encrypted Quorum Mask<br/>(quorumMet >= k)"]
    C -->|"ONLY 3 aggregate handles<br/>makePubliclyDecryptable"| D["Zama KMS Threshold<br/>Public Decryption"]
    D -->|"finalizeEpoch()<br/>FHE.checkSignatures"| E{"Net Residual == 0?"}
    E -->|"Yes (100% Antiphase)"| F["0 Reserve Touch<br/>0% CoW Slippage"]
    E -->|"Partial Net"| G["AntiphaseReserve<br/>Fills ONLY Net Residual"]
    F --> H["Branchless Pull Claim<br/>Dual ERC-7984 transfer<br/>+ Scoped Audit ACL"]
    G --> H
```

### Core Protocol Mechanics
1. **Constant-Path Encrypted Order & TWAP Ingestion (`submitIntent` & `createSchedule`):**
   - Every submission encrypts a paired `(euint64 buyUsdc, euint64 sellWbnb)` payload and unconditionally executes `confidentialTransferFrom` on **both** `cUSDC` and `cWBNB` (transferring encrypted `0` on the unused leg).
   - **BUY, SELL, and DECOY `(0, 0)`** produce identical event logs, identical HCU, and uniform execution paths — BscScan observers cannot tell direction or distinguish real orders from cover traffic.
   - Multi-epoch **TWAP/DCA Schedules** (`createSchedule` + permissionless `executeScheduleSlice` + `cancelSchedule`) escrow total encrypted budget upfront and drip slices into consecutive epochs without revealing direction or slice size.
2. **Exact Anti-Grief ERC-7984 Solvency:**
   - Because ERC-7984 transfers encrypted `0` instead of reverting on insufficient balance, `AntiphaseVault` exclusively accounts from the **actual returned `euint64 transferred`** handles — making phantom-order griefing mathematically impossible.
3. **Homomorphic CoW Netting & Sybil-Resistant Encrypted Quorum (`closeEpoch`):**
   - Snaps the live **Chainlink `BNB/USD`** price (`1e6` precision), computes `neededWbnb` and `neededUsdc` via native `FHE.mulDiv`, and nets opposing BUY and SELL waves inside ciphertext.
   - Tracks `activeOrderCount` over **distinct non-zero participant addresses** inside FHE. If an attacker tries to probe a single trader by submitting decoy `(0, 0)` wallets (or submitting twice from one wallet), `quorumMet = (activeOrderCount >= minActiveQuorum)` evaluates to `false` and masks the public residual handles to `(0, 0)` before KMS decryption.
   - **Minimal Public Disclosure:** Neither individual orders, nor gross `totalBuyUsdc`, nor gross `totalSellWbnb` are ever decrypted — **only** `(quorumMet, maskedNetWbnb, maskedNetUsdc)` are marked `FHE.makePubliclyDecryptable`.
4. **KMS-Verified Minimal Residual Settlement (`finalizeEpoch`) & Constant-Path Pull Claims (`claim`):**
   - Verifies Zama KMS threshold signatures via `FHE.checkSignatures`.
   - When `netWbnb == 0 && netUsdc == 0` (**100% Antiphase cancellation**), **zero tokens move between `AntiphaseVault` and `AntiphaseReserve`**.
   - When `quorumMet == false` (or if relayers stall past `DECRYPT_TIMEOUT = 1 hour` via `abortStaleEpoch`), the epoch cleanly aborts and `claim(epochId)` refunds 100% of every participant's encrypted deposits.
   - `claim(epochId)` unconditionally transfers both `cWBNB` and `cUSDC` (encrypted `0` on unused leg), achieving **exact `0` gas diff, `0` log diff, and `0` HCU diff** across BUY, SELL, and DECOY claims.
5. **Scoped Institutional Compliance (`grantAuditAccess`):**
   - Traders can call `grantAuditAccess(epochId, auditor)` to grant `FHE.allow` on **only** that single epoch's input and fill receipt handles — never exposing wallet balances, other epochs, or other traders.

---

## 3. Verified BSC Testnet Contracts (Chain ID 97)

All 5 Antiphase contracts are deployed on **BSC Testnet (`Chain ID 97`)** and verified **`exact_match` on Sourcify**:

| Contract | BSC Testnet Address | Verification | Role |
|---|---|---|---|
| **AntiphaseVault** | [`0xbfA729027543894828E473a1C2AbbA2215F27acE`](https://testnet.bscscan.com/address/0xbfA729027543894828E473a1C2AbbA2215F27acE) | [Sourcify Exact Match](https://repo.sourcify.dev/contracts/full_match/97/0xbfA729027543894828E473a1C2AbbA2215F27acE/) | Core FHE CoW Batch TWAP/DCA Vault (`ZamaMultiChainConfig`) |
| **AntiphaseReserve** | [`0x65c2DFB8b7596750babFD78eA7AD48c3Df562108`](https://testnet.bscscan.com/address/0x65c2DFB8b7596750babFD78eA7AD48c3Df562108) | [Sourcify Exact Match](https://repo.sourcify.dev/contracts/full_match/97/0x65c2DFB8b7596750babFD78eA7AD48c3Df562108/) | Post-netting residual liquidity backstop (`100k cUSDC / 200 cWBNB`) |
| **AntiphasePriceOracle** | [`0x54F5dE5A188A8254aa47d4A18f4572eB00983e0E`](https://testnet.bscscan.com/address/0x54F5dE5A188A8254aa47d4A18f4572eB00983e0E) | [Sourcify Exact Match](https://repo.sourcify.dev/contracts/full_match/97/0x54F5dE5A188A8254aa47d4A18f4572eB00983e0E/) | Chainlink `BNB/USD` `1e6` normalizer + staleness guard |
| **ConfidentialWBNB (`cWBNB`)** | [`0x0ABA68b725854b3ed8db3069E79877D0858dd6B4`](https://testnet.bscscan.com/address/0x0ABA68b725854b3ed8db3069E79877D0858dd6B4) | [Sourcify Exact Match](https://repo.sourcify.dev/contracts/full_match/97/0x0ABA68b725854b3ed8db3069E79877D0858dd6B4/) | OpenZeppelin `ERC7984ERC20Wrapper` (`6` dec, `rate = 1e12`) |
| **WBNBMock** | [`0x7c329E72A01022D74f3ed0eF7B9363bc25a09cB7`](https://testnet.bscscan.com/address/0x7c329E72A01022D74f3ed0eF7B9363bc25a09cB7) | [Sourcify Exact Match](https://repo.sourcify.dev/contracts/full_match/97/0x7c329E72A01022D74f3ed0eF7B9363bc25a09cB7/) | Testnet WBNB (`18` dec, native `deposit()` + capped faucet) |
| **Zama `cUSDCMock` (Official)** | [`0xbD875FBC6048461f703691793049Da082CeF9e78`](https://testnet.bscscan.com/address/0xbD875FBC6048461f703691793049Da082CeF9e78) | Canonical Zama | Official Zama BSC Testnet ERC-7984 USDC wrapper |
| **Chainlink `BNB/USD` (Official)** | [`0x2514895c72f50D8bd4B4F9b1110F0D6bD2c97526`](https://testnet.bscscan.com/address/0x2514895c72f50D8bd4B4F9b1110F0D6bD2c97526) | Canonical Chainlink | Live BSC Testnet `BNB/USD` AggregatorV3 (`8` decimals) |

---

## 4. Measured HCU Budget & Side-Channel Proof (`@fhevm/forge`)

Measured against BSC Testnet limits (`20,000,000` tx HCU / `5,000,000` depth HCU) across **12/12 passing Foundry tests** including **128/128 solvency fuzz runs**:

| Function | Tx HCU (% of 20M Cap) | Depth HCU (% of 5M Cap) | BUY / SELL / DECOY Parity |
|---|---|---|---|
| `submitIntent(...)` | `2,377,194` (`11.9%`) | `588,000` (`11.8%`) | **0 log diff · 0 HCU diff** |
| `closeEpoch(epochId)` | `5,223,096` (`26.1%`) | `2,193,000` (`43.9%`) | `O(1)` batch-size independent |
| `finalizeEpoch(...)` *(100% CoW)* | `0` (`0.0%`) | `0` (`0.0%`) | **0 Reserve touch · KMS verified** |
| `claim(epochId)` | `5,014,064` (`25.1%`) | `2,290,000` (`45.8%`) | **0 gas diff · 0 log diff · 0 HCU diff** |
| `createSchedule(...)` | `3,332,064` (`16.7%`) | `1,287,000` (`25.7%`) | Constant-path dual escrow |
| `executeScheduleSlice(...)` | `1,967,130` (`9.8%`) | `600,000` (`12.0%`) | Permissionless keeper drip |
| `cancelSchedule(...)` | `1,172,096` (`5.9%`) | `369,000` (`7.4%`) | Constant-path dual refund |

---

## 5. Live Multi-Wallet BSC Testnet E2E Proof

See [`deployments/bsc-testnet-e2e-proof.json`](./deployments/bsc-testnet-e2e-proof.json) and [`JUDGES.md`](./JUDGES.md) for clickable BscScan Testnet transaction proofs of:
- **Epoch 1:** 100% Antiphase CoW match (`Alice BUY` + `Bob SELL` + `Charlie DECOY`) with live Zama KMS threshold decryption `(true, 0, 0)`, **0 Reserve touch**, identical on-chain receipts, live EIP-712 user decryption, **live unauthorized-auditor ACL refusal**, and live scoped `grantAuditAccess`.
- **Epoch 2:** Partial CoW + residual Reserve settlement (`Alice BUY 2 BNB eq` + `Bob SELL 0.5 BNB`).
- **Epoch 3:** Sybil decoy probing defense (`Alice BUY` + `Charlie DECOY` → KMS decrypts `(false, 0, 0)`, Epoch aborted, 100% encrypted refund).

---

## 6. Reproducible Local Verification

```bash
git clone https://github.com/yuzuru99/antiphase.git
cd antiphase
npm install --legacy-peer-deps

# Run full Foundry FHEVM test suite (12 tests + 128 fuzz runs + HCU metering)
forge test -vv

# Run web desk locally
npm --prefix web install
npm --prefix web run dev
```

## License

MIT
