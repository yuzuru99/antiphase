# Judges' 3-Minute Verification Guide — Antiphase v2.0

Everything below is **live on BNB Smart Chain Testnet (Chain ID 97)**, verified **5/5 `exact_match` on Sourcify**, and reproducible locally with `forge test -vv` (**18/18 tests + 128 fuzz runs**).

---

## 1. Zero-Wallet Live Verification (60 Seconds)

1. Open the live web desk: **`https://antiphase.cloud.run`** (no wallet needed).
2. Confirm the top telemetry bar reads live BSC Testnet state directly from on-chain RPC:
   - Live **Chainlink `BNB/USD`** price from the ownerless, immutable `AntiphasePriceOracle` (`0x5BCE5ecf370e581D328A5189EdE0Cde8C8c06016`, `<= 1h` freshness, zero fallback)
   - Live active **Epoch ID**, strict deadline countdown, **Reserve** inventory, and last synced block number
3. Interact with the **Antiphase Signal Analyzer** (simulation model illustrating how opposing encrypted waves cancel to `0.00` public residual before external liquidity).
4. Click **`Proofs`** to inspect recorded live v2.0 BSC Testnet transactions, measured gas/log deltas across BUY/SELL/DECOY, and Foundry HCU headroom (`45.8%` max depth vs `5M` Chain 97 cap).
5. Click **`Contracts`** to confirm automatic on-chain wiring verification and direct **Sourcify Exact Match** + **BscScan Testnet** links for all 5 deployed v2.0 contracts.

---

## 2. Live BSC Testnet Multi-Wallet Proofs (v2.0 · Executed Dec 27, 2026)

Oracle snapshot at execution: **Chainlink `BNB/USD` = `$466.201433`** (`isChainlinkLive = true`).

### Epoch #2 — 100% Antiphase CoW Cancellation + Constant-Path On-Chain Proof
- **Alice BUY (`$466.201433` cUSDC):** [`0x938f5694…876ed81b2`](https://testnet.bscscan.com/tx/0x938f5694887ef0659d84107771bd6c03916f00fd383be8958da24fb876ed81b2) — `1,545,759 gas`, `55 logs`
- **Bob SELL (`1.000000` cWBNB):** [`0x4de781d1…ff721da12`](https://testnet.bscscan.com/tx/0x4de781d1c050af71a495146fb938dc85e27771e1c78e763f0db31f2ff721da12) — `1,545,747 gas`, `55 logs`
- **Charlie DECOY (`0, 0`):** [`0x808693b5…62aec8d53`](https://testnet.bscscan.com/tx/0x808693b513efa6995620ef01bf2971d52f3361e2ce252ba99dbc6d062aec8d53) — `1,545,735 gas`, `55 logs` *(Δ 0 logs; ≤ 24 gas ZKPoK calldata byte variance)*
- **`closeEpoch(2)`:** [`0x5115d423…12d33fda76`](https://testnet.bscscan.com/tx/0x5115d4238e117d7fcb975e69082f149fafd6e5e9e1fb446f71366e12d33fda76)
- **Live Zama KMS Public Decrypt (`11.35s`):** `(quorumMet = true, netWbnb = 0, netUsdc = 0)`
- **`finalizeEpoch(2)`:** [`0x56e36830…4af6a70bf`](https://testnet.bscscan.com/tx/0x56e36830899091b68995fa44ddffc33724ed1140cff7a4455ae2c774af6a70bf) — **Reserve touched `0` times!**
- **Constant-Path Claims (EXACT `0` gas diff & `0` log-count diff across BUY, SELL, DECOY!):**
  - Alice (`BUY`): [`0x73fc599a…77a36887c`](https://testnet.bscscan.com/tx/0x73fc599aaaede43763c72fa8fcad08abc37c271835197b2065e7e9d77a36887c) — **`846,533 gas`, `35 logs`**
  - Bob (`SELL`): [`0x74a928fe…ae74de34bd`](https://testnet.bscscan.com/tx/0x74a928fecc58a1472460f8e56e73e1105eaf27f70bfae815bc829bae74de34bd) — **`846,533 gas`, `35 logs`**
  - Charlie (`DECOY`): [`0xf0431542…4ce4cc33754`](https://testnet.bscscan.com/tx/0xf043154285e16c2657595ee8995f1ae74dacb319556a645bb4e384ce4cc33754) — **`846,533 gas`, `35 logs`**
- **Live EIP-712 User Decrypt & Scoped Audit ACL:**
  - Positive control: Alice decrypted exact receipt (`466,201,433` cUSDC → `1,000,000` cWBNB).
  - Negative control: Unauthorized Auditor strictly rejected by live Zama ACL (`Account 0xb849…0DFC is not entitled to decrypt`).
  - Alice called `grantAuditAccess(2, auditor)`: [`0xba7dfb00…08099919c`](https://testnet.bscscan.com/tx/0xba7dfb00b8bdd5bb00a9f4236306fe92b808bc6e64e170adf2a5c7e08099919c) → Auditor decrypted exact receipt (`466201433` / `1000000`) while staying locked out of wallet balances & other epochs.

### Epoch #4 — Partial CoW + Residual Reserve Settlement
- Alice BUY `2.0` BNB eq + Bob SELL `0.5` cWBNB → `0.5` cWBNB cancelled internally, ONLY `1.500000` cWBNB net residual decrypted by live Zama KMS (`13.48s`) and filled by `AntiphaseReserve`:
  - `closeEpoch(4)`: [`0xb7811e02…c0153098`](https://testnet.bscscan.com/tx/0xb7811e02bd0a738d07822b0c64ca98b1f7ee22cc1101bca30b854158c0153098)
  - `finalizeEpoch(4)`: [`0x062f4950…6a9e16a86`](https://testnet.bscscan.com/tx/0x062f4950e712cfd537546385a0a7d1e6c68cae467d91b8a1d162e1d6a9e16a86)
  - Claims: [`0x32ee3925…cb2da964c`](https://testnet.bscscan.com/tx/0x32ee3925c567482162844de248d91c7f50ebd51f40a0e0a94eed1c2cb2da964c) · [`0x8afc3e27…7adf56b7`](https://testnet.bscscan.com/tx/0x8afc3e2709482aa4528f4ffca51d36c7a1a96d881487f407b6c3c1b37adf56b7)

### Epoch #6 — Live Dust Sybil (`1 micro-USDC`) Probing Defense + Verified 100% Refund
- Whale BUY (`$466.201433` cUSDC) + DustSybil (`0.000001` cUSDC — below `$10` active quorum floor) → public `submissionCount == 2`, but encrypted thresholded `activeOrderCount == 1 < 2`:
  - Live Zama KMS Public Decrypt (`12.32s`): **`(quorumMet = false, netWbnb = 0, netUsdc = 0)`** — 0 bits leaked!
  - Exact 100% encrypted refund (`466,201,433` cUSDC) claimed and **decrypted live via Zama KMS** to verify exact balance return (full tx hashes in [`deployments/bsc-testnet-e2e-proof.json`](./deployments/bsc-testnet-e2e-proof.json)).

### Live 16-Epoch Opposing Encrypted TWAP Schedules (Epoch #8+)
- **Schedule #1 (16-Epoch BUY TWAP, `0.5` BNB eq / slice, owner `0x6003…9505`):** [`0x8f5eeb2c…f9f913aa`](https://testnet.bscscan.com/tx/0x8f5eeb2c29a6b2a8802bbe8193faae4befc87de94e7db249c1899ee4f9f913aa) · Slice 1 dripped into Epoch #8: [`0x5128b9da…ccc4271c`](https://testnet.bscscan.com/tx/0x5128b9da63aa1d05342c1c90a486b66f763edf231505e507e2a884a0ccc4271c)
- **Schedule #2 (16-Epoch SELL TWAP, `0.5` cWBNB / slice, owner `0xbb29…C61E`):** [`0x7bf7ccf5…bfa46b5b1`](https://testnet.bscscan.com/tx/0x7bf7ccf5bec30f044605bf7faafbd0e9d26c803efe3fd990055104ebfa46b5b1) *(16 full slices ready for permissionless judge dripping)*

---

## 3. Interactive Testnet Walkthrough with MetaMask / Rabby (2 Minutes)

1. Connect a wallet on **BSC Testnet (Chain ID 97)** (the app verifies on-chain contract wiring automatically before enabling writes).
2. Complete the 3 setup steps in **Testnet ERC-7984 Readiness**:
   - `1. MINT 2,000 cUSDC` (exact amount-limited approval to Zama's `cUSDCMock`)
   - `2. MINT 5 cWBNB` (exact amount-limited approval to `ConfidentialWBNB`)
   - `3. APPROVE 30D OP` (30-day bounded operator approval, revocable anytime with `REVOKE OP`)
3. If the current 90-second epoch window has elapsed, click **`CLOSE ELAPSED EPOCH`** to rotate cleanly into a fresh 90-second open epoch.
4. Submit a `BUY` (`>= $10` for active quorum), `SELL` (`>= 0.02 cWBNB`), or `DECOY (0, 0)` slice — both browser balance preflight and on-chain execution are side-independent.
5. **Testing alone?** Click `EXECUTE SLICE` on Schedule `#1` or `#2` (16-slice opposing schedules) to satisfy `k >= 2` quorum, then after the 90s deadline click `1. CLOSE EPOCH`, `2. FINALIZE KMS`, and `3. CLAIM / REFUND`.
6. Open **`Audit`** to sign an EIP-712 permit and decrypt your private receipt or grant/refresh scoped single-epoch access to a non-zero auditor address.

---

## 4. Local Foundry FHEVM Test Suite Verification (30 Seconds)

```bash
npm install --legacy-peer-deps
forge test -vv
```

All **18/18 test functions** pass (including **128/128 solvency fuzz runs**, strict deadline enforcement, stale-oracle abort escape hatch, dust Sybil rejection, bind-once vault & timelocked reserve withdrawal, unopened epoch guard, 64-bit schedule overflow clamping, audit ACL refresh, and HCU headroom checks).
