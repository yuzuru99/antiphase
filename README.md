# Antiphase (v2.0)

**Confidential FHE CoW Batch TWAP / DCA Vault on BNB Smart Chain**  
*Opposing encrypted BUY and SELL waves cancel homomorphically inside Zama FHEVM before touching public liquidity.*

[![Chain](https://img.shields.io/badge/BNB%20Smart%20Chain-Testnet%20(97)-eab308)](#3-verified-bsc-testnet-contracts-chain-id-97--v20)
[![Zama FHEVM](https://img.shields.io/badge/Zama-FHEVM%20%2B%20ERC--7984-10b981)](#2-how-antiphase-solves-it-only-possible-with-shared-encrypted-state--fhe)
[![Sourcify](https://img.shields.io/badge/Sourcify-5%2F5%20Exact%20Match-10b981)](#3-verified-bsc-testnet-contracts-chain-id-97--v20)
[![License: MIT](https://img.shields.io/badge/License-MIT-9aa3b0)](#license)

> Built for the **BNB Privacy Hackathon — Zama Confidential Onchain Finance Track**.  
> Uses **`ZamaMultiChainConfig`** (zero hardcoded coprocessor addresses), official Zama **`cUSDCMock`**, and an **ownerless, immutable live Chainlink `BNB/USD`** normalizer (`<= 1 hour` freshness, zero hardcoded fallback price). Live web desk: **`https://antiphase.cloud.run`**.

---

## 1. The Problem: Public TWAP & DCA Is Predictable Alpha for MEV Bots

DAOs, treasuries, funds, and active traders split large orders into TWAP / DCA slices to reduce AMM price impact. On transparent chains, splitting an order creates a repeating, predictable signature:
- Block-by-block direction and slice cadence leak immediately on explorers and mempools.
- Searchers front-run upcoming slices and sandwich every execution leg.
- Two opposing treasuries (one DCA-buying BNB, another DCA-selling BNB) both pay AMM fees and slippage instead of netting against each other.

## 2. How Antiphase Solves It (Only Possible with Shared Encrypted State / FHE)

Zero-knowledge proofs can hide a single user's private state, but they cannot homomorphically aggregate and net **multiple mutually distrusting users' encrypted order flows** inside a single shared contract state without an off-chain trusted coordinator.

**Antiphase** runs batch clearing and multi-epoch TWAP/DCA scheduling directly on-chain inside **Zama FHEVM** over **OpenZeppelin ERC-7984** confidential tokens (`cUSDC` & `cWBNB`):

```mermaid
flowchart LR
    A["Traders / DAOs<br/>BUY · SELL · DECOY (0,0)<br/>or Multi-Epoch TWAP"] -->|"@zama-fhe/sdk ZKPoK<br/>Uniform Dual ERC-7984 Pull<br/>Strict closesAt Deadline"| B["AntiphaseVault (v2.0)<br/>Encrypted Epoch Accumulators<br/>totalBuyUsdc, totalSellWbnb,<br/>activeOrderCount (>= $10 floor)"]
    B -->|"closeEpoch()<br/>Live Chainlink <= 1h"| C["Homomorphic CoW Netting<br/>+ Thresholded Quorum Mask<br/>(quorumMet >= k)"]
    C -->|"ONLY 3 aggregate handles<br/>makePubliclyDecryptable"| D["Zama KMS Threshold<br/>Public Decryption"]
    D -->|"finalizeEpoch()<br/>FHE.checkSignatures"| E{"Net Residual == 0?"}
    E -->|"Yes (100% Antiphase)"| F["0 Reserve Touch<br/>0% CoW Slippage"]
    E -->|"Partial Net"| G["AntiphaseReserve (Bind-Once)<br/>Fills ONLY Net Residual"]
    F --> H["Constant-Path Pull Claim<br/>Dual ERC-7984 Transfer<br/>+ Scoped Audit ACL"]
    G --> H
```

### Core Protocol Mechanics & v2.0 Audit-Hardened Invariants
1. **Strict Epoch Deadlines & Blind Submission Window (`submitIntent` & `executeScheduleSlice`):**
   - Both `submitIntent` and `executeScheduleSlice` strictly enforce `block.timestamp < ep.closesAt` (`EpochSubmissionWindowClosed` revert once elapsed). No participant can submit after the deadline and immediately settle at a known post-deadline oracle price.
   - Clearing uses the live Chainlink `BNB/USD` price observed at `closeEpoch` (no per-order slippage limit; documented explicitly in the desk UI).
2. **Constant-Path On-Chain Execution & Side-Independent Browser Preflight:**
   - Every submission encrypts a paired `(euint64 buyUsdc, euint64 sellWbnb)` payload and unconditionally executes `confidentialTransferFrom` on **both** `cUSDC` and `cWBNB` (transferring encrypted `0` on the unused leg).
   - Browser balance preflight queries and decrypts **both** initialized ERC-7984 token balances uniformly across BUY, SELL, and DECOY so neither RPC observers nor relayers can infer order direction before encryption.
   - For initialized participants in the sampled live epoch, `claim(epochId)` achieves **exact `0` gas diff, `0` log-count diff, and `0` HCU diff** across BUY, SELL, and DECOY (`EpochClaimed` indexes the caller address and emits receipt handles).
3. **Exact Anti-Grief ERC-7984 Custody & Overflow-Clamped TWAP Schedules:**
   - Because ERC-7984 transfers encrypted `0` instead of reverting on insufficient balance, `AntiphaseVault` exclusively accounts from the **actual returned `euint64 transferred`** handles.
   - `createSchedule` clamps encrypted per-slice amounts to `type(uint64).max / totalSlices` prior to `FHE.mul` to prevent 64-bit wraparound. Due slices are executed permissionlessly (`executeScheduleSlice`, manual keeper drip — no automated off-chain bot required).
4. **Thresholded Minimum-Notional Encrypted Quorum (`closeEpoch`):**
   - Tracks `activeOrderCount` over **distinct wallet addresses** whose cumulative epoch commitment meets `minActiveBuyUsdc` (`$10 cUSDC`) or `minActiveSellWbnb` (`0.02 cWBNB`).
   - Defeats `(0, 0)` decoy probing, single-wallet repeat submissions, and `1 micro-unit` dust Sybil unmasking (note: quorum is a thresholded distinct-address quorum, not identity/KYC verification — an adversary willing to commit real capital `>= $10` across multiple wallets still participates as an active trader).
   - **Minimal Public Disclosure:** Only `(quorumMet, maskedNetWbnb, maskedNetUsdc)` are marked `FHE.makePubliclyDecryptable`; gross `totalBuyUsdc` and `totalSellWbnb` are never decrypted.
5. **Ownerless Immutable Oracle, Bind-Once Timelocked Reserve & Permissionless Escape Hatches:**
   - `AntiphasePriceOracle` has **no owner**, an immutable Chainlink feed, strict `<= 1 hour` freshness, and **zero fallback price**. `AntiphaseVault` binds `oracle` and `reserve` as **`immutable`**; `AntiphaseReserve` binds its vault **once** (`bindVault`) and gates owner reserve withdrawals behind `Ownable2Step`, a **24-hour timelock**, and `decryptingEpochCount == 0`.
   - Two permissionless liveness escape hatches guarantee funds can never be stranded: `abortStaleEpoch` (1-hour KMS timeout) and `abortEpochOnStaleOracle` (rotates epoch and unlocks 100% encrypted refunds if Chainlink goes stale).
6. **Scoped Institutional Compliance (`grantAuditAccess`):**
   - Traders can call `grantAuditAccess(epochId, auditor)` to grant `FHE.allow` on the current stored input and (once claimed) receipt handles of a single epoch without exposing wallet balances or other epochs. Re-calling after additional slices or after `claim()` refreshes ACL on the latest handles.

---

## 3. Verified BSC Testnet Contracts (Chain ID 97 · v2.0)

All 5 Antiphase v2.0 contracts are deployed on **BSC Testnet (`Chain ID 97`)** and verified **`exact_match` on Sourcify**:

| Contract | BSC Testnet Address | Verification | Role |
|---|---|---|---|
| **AntiphaseVault (v2.0)** | [`0x62c836DEb85C561f0d3B78BD78D8C56918f0AF07`](https://testnet.bscscan.com/address/0x62c836DEb85C561f0d3B78BD78D8C56918f0AF07) | [Sourcify Exact Match](https://repo.sourcify.dev/contracts/full_match/97/0x62c836DEb85C561f0d3B78BD78D8C56918f0AF07/) | Core FHE CoW Batch TWAP/DCA Vault (`immutable` oracle/reserve, strict deadline, `$10` quorum floor) |
| **AntiphaseReserve (v2.0)** | [`0x0AE73a4c087D530ed2BCde1C12631a2B60183388`](https://testnet.bscscan.com/address/0x0AE73a4c087D530ed2BCde1C12631a2B60183388) | [Sourcify Exact Match](https://repo.sourcify.dev/contracts/full_match/97/0x0AE73a4c087D530ed2BCde1C12631a2B60183388/) | Bind-once residual liquidity backstop (`100k cUSDC / 200 cWBNB`, 24h withdraw timelock) |
| **AntiphasePriceOracle (v2.0)** | [`0x5BCE5ecf370e581D328A5189EdE0Cde8C8c06016`](https://testnet.bscscan.com/address/0x5BCE5ecf370e581D328A5189EdE0Cde8C8c06016) | [Sourcify Exact Match](https://repo.sourcify.dev/contracts/full_match/97/0x5BCE5ecf370e581D328A5189EdE0Cde8C8c06016/) | Ownerless immutable Chainlink `BNB/USD` normalizer (`<= 1h` freshness, zero fallback) |
| **ConfidentialWBNB (`cWBNB`)** | [`0x27fe4C082877FCA62bF07082fe6d3f78946a9ca0`](https://testnet.bscscan.com/address/0x27fe4C082877FCA62bF07082fe6d3f78946a9ca0) | [Sourcify Exact Match](https://repo.sourcify.dev/contracts/full_match/97/0x27fe4C082877FCA62bF07082fe6d3f78946a9ca0/) | OpenZeppelin `ERC7984ERC20Wrapper` (`6` dec, `rate = 1e12`) |
| **WBNBMock (v2.0)** | [`0xB1ff1fE50D3749a5Daa77C96D11589F0CA028cC4`](https://testnet.bscscan.com/address/0xB1ff1fE50D3749a5Daa77C96D11589F0CA028cC4) | [Sourcify Exact Match](https://repo.sourcify.dev/contracts/full_match/97/0xB1ff1fE50D3749a5Daa77C96D11589F0CA028cC4/) | Faucet-only testnet WBNB (`18` dec, capped `100 WBNB`/call, no shared native pool) |
| **Zama `cUSDCMock` (Official)** | [`0xbD875FBC6048461f703691793049Da082CeF9e78`](https://testnet.bscscan.com/address/0xbD875FBC6048461f703691793049Da082CeF9e78) | Canonical Zama | Official Zama BSC Testnet ERC-7984 USDC wrapper |
| **Chainlink `BNB/USD` (Official)** | [`0x2514895c72f50D8bd4B4F9b1110F0D6bD2c97526`](https://testnet.bscscan.com/address/0x2514895c72f50D8bd4B4F9b1110F0D6bD2c97526) | Canonical Chainlink | Live BSC Testnet `BNB/USD` AggregatorV3 (`8` decimals) |

---

## 4. Measured HCU Budget & Side-Channel Proof (`@fhevm/forge`)

Measured against BSC Testnet limits (`20,000,000` tx HCU / `5,000,000` depth HCU) across **18/18 passing Foundry test functions** (including **128/128 solvency fuzz runs** and 7 audit regression suites):

| Function | Tx HCU (% of 20M Cap) | Depth HCU (% of 5M Cap) | BUY / SELL / DECOY Parity |
|---|---|---|---|
| `submitIntent(...)` | `2,305,194` (`11.5%`) | `714,000` (`14.3%`) | **0 log diff · 0 HCU diff** |
| `closeEpoch(epochId)` | `5,223,096` (`26.1%`) | `2,193,000` (`43.9%`) | `O(1)` batch-size independent |
| `finalizeEpoch(...)` *(100% CoW)* | `0` (`0.0%`) | `0` (`0.0%`) | **0 Reserve touch · KMS verified** |
| `claim(epochId)` | `5,014,064` (`25.1%`) | `2,290,000` (`45.8%`) | **0 gas diff · 0 log diff · 0 HCU diff** |
| `createSchedule(...)` | `3,770,096` (`18.9%`) | `1,506,032` (`30.1%`) | Constant-path · 64-bit overflow-clamped |
| `executeScheduleSlice(...)` | `1,895,130` (`9.5%`) | `726,000` (`14.5%`) | Permissionless manual drip |
| `cancelSchedule(...)` | `1,172,096` (`5.9%`) | `369,000` (`7.4%`) | Constant-path dual refund |

---

## 5. Live Multi-Wallet BSC Testnet E2E Proof (v2.0)

See [`deployments/bsc-testnet-e2e-proof.json`](./deployments/bsc-testnet-e2e-proof.json) and [`JUDGES.md`](./JUDGES.md) for clickable BscScan Testnet proofs on v2.0:
- **Epoch #2:** 100% Antiphase CoW match (`Alice BUY $466.20` + `Bob SELL 1.0 cWBNB` + `Charlie DECOY`) — live Zama KMS (`11.35s`) → `(true, 0, 0)`, **0 Reserve touch**, exact `846,533` claim gas / `35` logs across all 3 sides, live classified unauthorized-auditor ACL refusal, and live scoped `grantAuditAccess`.
- **Epoch #4:** Partial CoW + residual Reserve settlement (`Alice BUY 2 BNB eq` + `Bob SELL 0.5 BNB`) — live Zama KMS (`13.48s`) → `(true, 1500000, 0)` (`1.5 cWBNB` residual filled by Reserve).
- **Epoch #6:** Live Dust Sybil (`1 micro-USDC`) probing defense (`Whale BUY` + `DustSybil 0.000001 cUSDC`) — live Zama KMS (`12.32s`) → `(false, 0, 0)`, Epoch aborted, and **100% encrypted refund (`466.201433 cUSDC`) decrypted and verified live via Zama KMS**.
- **Live 16-Epoch Opposing TWAP Schedules (`#1` BUY & `#2` SELL):** Two distinct treasury wallets seeded for 16 consecutive epochs starting at Epoch #8 so judges testing alone can always trigger quorum.

---

## 6. Reproducible Local Verification

```bash
git clone https://github.com/yuzuru99/antiphase.git
cd antiphase
npm install --legacy-peer-deps

# Run full Foundry FHEVM test suite (18 test functions + 128 fuzz runs + HCU metering)
forge test -vv

# Build and run hardened web desk locally (with CSP & COOP/COEP headers)
npm --prefix web install
npm --prefix web run build
node web/server.mjs
```

## License

MIT
