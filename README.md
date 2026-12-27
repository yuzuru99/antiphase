# Antiphase (v2.1)

**Confidential FHE CoW Batch TWAP / DCA Vault on BNB Smart Chain**  
*Opposing encrypted BUY and SELL waves cancel homomorphically inside Zama FHEVM before touching public liquidity.*

[![Chain](https://img.shields.io/badge/BNB%20Smart%20Chain-Testnet%20(97)-eab308)](#3-verified-bsc-testnet-contracts-chain-id-97--v21)
[![Zama FHEVM](https://img.shields.io/badge/Zama-FHEVM%20%2B%20ERC--7984-10b981)](#2-how-antiphase-solves-it-only-possible-with-shared-encrypted-state--fhe)
[![Sourcify](https://img.shields.io/badge/Sourcify-5%2F5%20Exact%20Match-10b981)](#3-verified-bsc-testnet-contracts-chain-id-97--v21)
[![Ownerless](https://img.shields.io/badge/Admin%20Keys-Renounced%20(0x0)-10b981)](#3-verified-bsc-testnet-contracts-chain-id-97--v21)
[![License: MIT](https://img.shields.io/badge/License-MIT-9aa3b0)](#license)

> Built for the **BNB Privacy Hackathon — Zama Confidential Onchain Finance Track**.  
> Uses **`ZamaMultiChainConfig`** (zero hardcoded coprocessor addresses), official Zama **`cUSDCMock`**, and an **ownerless, immutable live Chainlink `BNB/USD`** normalizer (`<= 1 hour` freshness, zero hardcoded fallback price). Both `AntiphaseVault` and `AntiphaseReserve` have **renounced ownership (`owner() == 0x0`)** on BSC Testnet. Live web desk: **`https://antiphase.cloud.run`**.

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
    A["Traders / DAOs<br/>BUY · SELL · DECOY (0,0)<br/>or Multi-Epoch TWAP"] -->|"@zama-fhe/sdk ZKPoK<br/>Uniform Dual ERC-7984 Pull<br/>Strict closesAt Deadline"| B["AntiphaseVault (v2.1)<br/>Ownerless · Immutable Wiring<br/>totalBuyUsdc, totalSellWbnb,<br/>activeOrderCount (>= $10 floor)"]
    B -->|"closeEpoch()<br/>Live Chainlink <= 1h<br/>10m Close Grace"| C["Homomorphic CoW Netting<br/>+ Thresholded Quorum Mask<br/>(quorumMet >= k)"]
    C -->|"ONLY 3 aggregate handles<br/>makePubliclyDecryptable"| D["Zama KMS Threshold<br/>Public Decryption"]
    D -->|"finalizeEpoch()<br/>FHE.checkSignatures"| E{"Net Residual == 0?"}
    E -->|"Yes (100% Antiphase)"| F["0 Reserve Touch<br/>0% CoW Slippage"]
    E -->|"Partial Net"| G["AntiphaseReserve (Ownerless)<br/>Fills ONLY Net Residual"]
    F --> H["Constant-Path Pull Claim<br/>Dual ERC-7984 Transfer<br/>+ Versioned Audit ACL"]
    G --> H
```

### Core Protocol Mechanics & v2.1 Audit-Hardened Invariants
1. **Strict Epoch Deadlines & Bounded Pricing Window (`submitIntent`, `executeScheduleSlice`, `closeEpoch`):**
   - `submitIntent` and `executeScheduleSlice` revert once `block.timestamp >= ep.closesAt` (`EpochSubmissionWindowClosed`).
   - `closeEpoch` enforces a **`10-minute` (`MAX_CLOSE_GRACE`)** pricing window after `closesAt`: within `[closesAt, closesAt + 10m]` it clears at live Chainlink `BNB/USD`; past `closesAt + 10m` it automatically aborts for 100% encrypted refunds and rotates to the next epoch, eliminating hours-later price cherry-picking. *(Intentional tradeoff: the 10-minute grace window gives permissionless callers practical liveness on testnet while bounding close-time price drift; there is no per-user slippage bound within that window, as disclosed in the desk UI.)*
2. **Constant-Path On-Chain Execution & Side-Independent Browser Preflight:**
   - Every submission encrypts a paired `(euint64 buyUsdc, euint64 sellWbnb)` payload and unconditionally executes `confidentialTransferFrom` on **both** `cUSDC` and `cWBNB` (transferring encrypted `0` on the unused leg).
   - Browser balance preflight queries and decrypts **both** initialized ERC-7984 token balances uniformly across BUY, SELL, and DECOY so application-level RPC/relayer call sequences match regardless of order side.
   - For initialized participants in the live Chain 97 sample (Epoch #4), `claim(epochId)` executes with **exact `0` gas diff (`851,936`), `0` log-count diff (`35`), and `0` HCU diff** across BUY, SELL, and DECOY.
3. **Exact Anti-Grief ERC-7984 Custody & Overflow-Clamped TWAP Schedules:**
   - Because ERC-7984 transfers encrypted `0` instead of reverting on insufficient balance, `AntiphaseVault` accounts strictly from the **actual returned `euint64 transferred`** handles. Solvency holds by construction (exact escrow accounting + `ceil` reserve pricing); integer floor division in `FHE.mulDiv` may leave sub-unit rounding dust in the vault.
   - `createSchedule` clamps encrypted per-slice amounts to `type(uint64).max / totalSlices` prior to `FHE.mul` to prevent 64-bit wraparound and emits observable refund ciphertext handles on completion/cancellation. Due slices are executed permissionlessly (`executeScheduleSlice`, manual keeper drip — no automated off-chain bot required).
4. **Anti-Dust Minimum-Notional Encrypted Quorum (`closeEpoch`):**
   - Tracks `activeOrderCount` over **distinct wallet addresses** whose cumulative epoch commitment meets an on-chain enforced floor of **`>= $10.00 cUSDC`** (`10_000_000`) or **`>= 0.02 cWBNB`** (`20_000`).
   - Defeats `(0, 0)` decoy probing, single-wallet repeat submissions, and `1 micro-unit` dust Sybil unmasking. *(Honest threat-model note: this is an economic anti-dust floor, not identity/KYC verification — an adversary willing to commit real capital `>= $10` across another wallet still participates as an active trader, and `quorumMet` itself is disclosed in the public 3-tuple.)*
   - **Minimal Public Disclosure:** Only `(quorumMet, maskedNetWbnb, maskedNetUsdc)` are marked `FHE.makePubliclyDecryptable`; gross `totalBuyUsdc` and `totalSellWbnb` are never decrypted.
5. **Bounded Governance Timelocks, Open-Epoch Reserve Gate & Ownerless Testnet Deployment:**
   - `AntiphasePriceOracle` has **no owner**, immutable Chainlink feed, `<= 1 hour` freshness, and **zero fallback price**.
   - `AntiphaseVault` enforces `10s <= epochDuration <= 7 days`, `2 <= minActiveQuorum <= 16`, `$10 / 0.02 cWBNB` floors, and a **24-hour timelock** (`queueVaultParameters` / `executeVaultParameters`).
   - `AntiphaseReserve` binds its vault **once** (`bindVault`) and enforces an on-chain **`>= 24 hours` withdraw timelock** blocked during both `Decrypting` epochs (`decryptingEpochCount > 0`) AND active `Open` epochs with live submissions (`hasActiveOpenSubmissions()`).
   - On BSC Testnet, `DeployAntiphase.s.sol` **renounces ownership (`owner() == 0x0`)** on both `AntiphaseVault` and `AntiphaseReserve` immediately after bind & seed so live testnet contracts are 100% ownerless and immutable. **Intentional consequence:** live testnet parameters (`epochDuration = 90s`, `minActiveQuorum = 2`, `$10 / 0.02 cWBNB` floor) are permanently frozen and owner-gated `executeWithdrawReserve` is permanently disabled — the seeded mock testnet reserve can only ever settle epochs (permissionless `seedLiquidity` remains available if top-ups are ever desired). Production deployments can instead pass `OWNER_ADDRESS=<multisig>` to retain 24h-timelocked governance.
   - Two permissionless escape hatches guarantee liveness: `abortStaleEpoch` (`1h` KMS timeout) and `abortEpochOnStaleOracle` (`>1h` stale feed).
6. **Versioned Scoped Institutional Compliance (`grantAuditAccess` & `isAuditAccessCurrent`):**
   - Traders call `grantAuditAccess(epochId, auditor)` to grant `FHE.allow` on the current input and (once claimed) receipt handles of a single epoch without exposing wallet balances or other epochs.
   - `positionVersion` increments on every submission and on `claim()`, so `isAuditAccessCurrent(epochId, trader, auditor)` immediately reports `false` whenever newer handles require a refresh.

---

## 3. Verified BSC Testnet Contracts (Chain ID 97 · v2.1)

All 5 Antiphase contracts are deployed on **BSC Testnet (`Chain ID 97`)**, verified **`exact_match` on Sourcify**, and **pinned independently** inside [`web/src/config.js`](./web/src/config.js) (`PINNED_RELEASE`):

| Contract | BSC Testnet Address | Owner | Verification | Role |
|---|---|---|---|---|
| **AntiphaseVault (v2.1)** | [`0x966724A9b77f0c327C6092168E3ee123FBC79F9C`](https://testnet.bscscan.com/address/0x966724A9b77f0c327C6092168E3ee123FBC79F9C) | `0x0` *(Renounced)* | [Sourcify Exact Match](https://repo.sourcify.dev/contracts/full_match/97/0x966724A9b77f0c327C6092168E3ee123FBC79F9C/) | Core FHE CoW Batch TWAP Vault (10m close grace, `$10` floor, 24h bounded param timelock) |
| **AntiphaseReserve (v2.1)** | [`0x2d63617D71A39986D6cb109ef9ff7152fF184ab9`](https://testnet.bscscan.com/address/0x2d63617D71A39986D6cb109ef9ff7152fF184ab9) | `0x0` *(Renounced)* | [Sourcify Exact Match](https://repo.sourcify.dev/contracts/full_match/97/0x2d63617D71A39986D6cb109ef9ff7152fF184ab9/) | Bind-once residual liquidity backstop (`100k cUSDC / 200 cWBNB`, `>=24h` delay, Decrypting & Open-epoch gates) |
| **AntiphasePriceOracle (v2.0)** | [`0x5BCE5ecf370e581D328A5189EdE0Cde8C8c06016`](https://testnet.bscscan.com/address/0x5BCE5ecf370e581D328A5189EdE0Cde8C8c06016) | None *(Ownerless)* | [Sourcify Exact Match](https://repo.sourcify.dev/contracts/full_match/97/0x5BCE5ecf370e581D328A5189EdE0Cde8C8c06016/) | Ownerless immutable Chainlink `BNB/USD` normalizer (`<= 1h` freshness, zero fallback) |
| **ConfidentialWBNB (`cWBNB`)** | [`0x27fe4C082877FCA62bF07082fe6d3f78946a9ca0`](https://testnet.bscscan.com/address/0x27fe4C082877FCA62bF07082fe6d3f78946a9ca0) | None | [Sourcify Exact Match](https://repo.sourcify.dev/contracts/full_match/97/0x27fe4C082877FCA62bF07082fe6d3f78946a9ca0/) | OpenZeppelin `ERC7984ERC20Wrapper` (`6` dec, `rate = 1e12`) |
| **WBNBMock (v2.0)** | [`0xB1ff1fE50D3749a5Daa77C96D11589F0CA028cC4`](https://testnet.bscscan.com/address/0xB1ff1fE50D3749a5Daa77C96D11589F0CA028cC4) | None | [Sourcify Exact Match](https://repo.sourcify.dev/contracts/full_match/97/0xB1ff1fE50D3749a5Daa77C96D11589F0CA028cC4/) | Faucet-only testnet WBNB (`18` dec, capped `100 WBNB`/call) |
| **Zama `cUSDCMock` (Official)** | [`0xbD875FBC6048461f703691793049Da082CeF9e78`](https://testnet.bscscan.com/address/0xbD875FBC6048461f703691793049Da082CeF9e78) | Canonical Zama | Canonical Zama | Official Zama BSC Testnet ERC-7984 USDC wrapper |
| **Chainlink `BNB/USD` (Official)** | [`0x2514895c72f50D8bd4B4F9b1110F0D6bD2c97526`](https://testnet.bscscan.com/address/0x2514895c72f50D8bd4B4F9b1110F0D6bD2c97526) | Canonical Chainlink | Canonical Chainlink | Live BSC Testnet `BNB/USD` AggregatorV3 (`8` decimals) |

---

## 4. Measured HCU Budget & Side-Channel Proof (`@fhevm/forge`)

Measured against BSC Testnet limits (`20,000,000` tx HCU / `5,000,000` depth HCU) across **24/24 passing Foundry test functions** (including **128/128 solvency fuzz runs** and 13 security regression suites):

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

## 5. Live Multi-Wallet BSC Testnet E2E Proof (v2.1)

See [`deployments/bsc-testnet-e2e-proof.json`](./deployments/bsc-testnet-e2e-proof.json) and [`JUDGES.md`](./JUDGES.md) for clickable BscScan Testnet proofs on v2.1:
- **Epoch #4:** Strict 100% Antiphase CoW match (`Alice BUY 466.066212 cUSDC` + `Bob SELL 1.000000 cWBNB` + `Charlie DECOY`) — live Zama KMS (`18.00s`) → `(true, 0, 0)`, **0 Reserve touch**, exact `851,936` claim gas / `35` logs across all 3 sides, strict Zama ACL entitlement refusal, and live versioned `grantAuditAccess` (`isAuditAccessCurrent: false → true`).
- **Epoch #6:** Partial CoW + exact residual Reserve settlement (`Alice BUY 2.0 BNB eq` + `Bob SELL 0.5 cWBNB`) — live Zama KMS (`15.67s`) → `(true, 1500000, 0)` (`1.500000 cWBNB` exact residual), with both Alice's and Bob's claimed receipts decrypted and verified live.
- **Epoch #8:** Live Dust Sybil (`0.000001 cUSDC` / `1` micro-cUSDC) defense — live Zama KMS (`13.45s`) → `(false, 0, 0)`, Epoch aborted, both Alice and Charlie claimed refunds, and Alice's **`466.066212 cUSDC`** refund handle decrypted and verified live via Zama KMS.
- **16-Epoch Opposing TWAP Schedules (`#1` BUY & `#2` SELL, started at Epoch #10):** Created by two recoverable demo treasury accounts (`TWAP_SIGNERS_PATH` outside git) with per-leg event journaling so judges testing alone can drip slices.

---

## 6. Reproducible Local Verification

```bash
git clone https://github.com/yuzuru99/antiphase.git
cd antiphase
npm install --legacy-peer-deps

# Run full Foundry FHEVM test suite (24 test functions + 128 fuzz runs + HCU metering)
forge test -vv

# Build and run hardened web desk locally (with CSP including official backup RPCs & COOP/COEP headers)
npm --prefix web install
npm --prefix web run build
node web/server.mjs
```

## License

MIT
