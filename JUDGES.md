# Judges' 3-Minute Verification Guide — Antiphase

Everything below is **live on BNB Smart Chain Testnet (Chain ID 97)**, verified **exact-match on Sourcify**, and reproducible locally with `forge test -vv`.

---

## 1. Zero-Wallet Live Verification (60 Seconds)

1. Open the live web desk: **`https://antiphase.cloud.run`** (no wallet needed).
2. Confirm the top telemetry bar reads live BSC Testnet state directly from on-chain RPC:
   - Live **Chainlink `BNB/USD`** price from `AntiphasePriceOracle` (`0x54F5dE5A188A8254aa47d4A18f4572eB00983e0E`)
   - Live active **Epoch ID**, countdown timer, and **Reserve** inventory
3. Drag the **Antiphase Signal Analyzer** sliders or click `EP #1 · 100% COW`, `EP #2 · PARTIAL`, and `EP #3 · SYBIL` to see how opposing encrypted BUY/SELL TWAP waves cancel to `0.00` public residual before reaching external liquidity.
4. Click the **`Proofs`** tab to inspect all live multi-wallet BSC Testnet transactions, exact on-chain gas/log parity across BUY/SELL/DECOY, and Foundry HCU measurements.
5. Click the **`Contracts`** tab for direct **Sourcify Exact Match** and **BscScan Testnet** links to all 5 deployed contracts.

---

## 2. Live BSC Testnet Multi-Wallet Transaction Proofs (Executed Dec 26, 2026)

Oracle snapshot at execution: **Chainlink `BNB/USD` = `$463.427827`** (`isChainlinkLive = true`).

### Epoch #1 — 100% Antiphase CoW Cancellation + Zero-Leakage On-Chain Proof
- **Alice BUY (`$463.427827` cUSDC):** [`0x721616b5…7b5cf456`](https://testnet.bscscan.com/tx/0x721616b58e5c83a8267adffac9ad7e7157f4a1c32f0e1485bf0ccf0d7b5cf456) — `1,546,495 gas`, `55 logs`
- **Bob SELL (`1.000000` cWBNB):** [`0xa0f140e7…218b2395`](https://testnet.bscscan.com/tx/0xa0f140e7885e225568f9ff1d6d64d9eb1001427db10305839d7e6e08218b2395) — `1,546,519 gas`, `55 logs` *(+24 gas = 2 non-zero random bytes in ZKPoK calldata, 0 execution diff)*
- **Charlie DECOY (`0, 0`):** [`0x764b1248…64858bc`](https://testnet.bscscan.com/tx/0x764b1248cbfbe4cb8a047090a2df79fae6d85e596f15b8ebc944b236a64858bc) — `1,546,495 gas`, `55 logs` *(exact `0` gas diff vs BUY!)*
- **`closeEpoch(1)`:** [`0x80a76b99…b59dc1d`](https://testnet.bscscan.com/tx/0x80a76b99c6191100745bded4bd54972f5b08947e236ca0ea91a006ff2b59dc1d)
- **Live Zama KMS Public Decrypt (`11.55s`):** `(quorumMet = true, netWbnb = 0, netUsdc = 0)`
- **`finalizeEpoch(1)`:** [`0x280bdf41…98149ab5`](https://testnet.bscscan.com/tx/0x280bdf41593577129a0dc63ec2c96af2ab0f8e17a9e332f01ff9eb7498149ab5) — **Reserve touched `0` times!**
- **Constant-Path Claims (EXACT `0` gas diff & `0` log diff across BUY, SELL, DECOY!):**
  - Alice (`BUY`): [`0x3fad43b8…cf34f92`](https://testnet.bscscan.com/tx/0x3fad43b86d66977a19d334079f2b20fc6ec4c574469432639ea118085cf34f92) — **`843,776 gas`, `35 logs`**
  - Bob (`SELL`): [`0xa4c6a271…218566d`](https://testnet.bscscan.com/tx/0xa4c6a2714a17a5711521cd29106f58cfe867a72e1b49bbdc5878a7db0218566d) — **`843,776 gas`, `35 logs`**
  - Charlie (`DECOY`): [`0xee4b60c9…0f1d55c5`](https://testnet.bscscan.com/tx/0xee4b60c97c20596fc67d3e6128601f796cb0adab3470c8003d2e70120f1d55c5) — **`843,776 gas`, `35 logs`**
- **Live EIP-712 User Decrypt & Scoped Audit ACL:**
  - Alice decrypted receipt: `inputUsdc = 463,427,827` (`$463.427827`), `receivedWbnb = 1,000,000` (`1.000000 cWBNB`).
  - Unauthorized Auditor rejected by live Zama KMS/ACL (`Account 0x534a...6aFB is not entitled to decrypt`).
  - Alice called `grantAuditAccess(1, auditor)`: [`0xc6e2ce5b…dc0f48c3`](https://testnet.bscscan.com/tx/0xc6e2ce5b2d2c06ffee030bd9a3750c727371559b3068f06198f79d89dc0f48c3) → Auditor decrypted exact receipt (`463427827` / `1000000`) while remaining locked out of wallet balances & other epochs.

### Epoch #2 — Partial CoW + Residual Reserve Settlement
- Alice BUY `2.0` BNB eq (`$926.86`) + Bob SELL `0.5` cWBNB → `0.5` cWBNB cancelled internally in Antiphase CoW, ONLY `1.500000` cWBNB net residual decrypted by live Zama KMS (`12.92s`) and filled by `AntiphaseReserve`:
  - `closeEpoch(2)`: [`0x26f9e0b9…dd4173d7`](https://testnet.bscscan.com/tx/0x26f9e0b98f65dfa600092be58a7d18f8b2a04a36fd177643c937462bdd4173d7)
  - `finalizeEpoch(2)`: [`0x26f2d1eb…6a76765f`](https://testnet.bscscan.com/tx/0x26f2d1eb0eb2856e25ca8b82c4b2b2c816a56424c81ec115013fc9b26a76765f)

### Epoch #3 — Live Sybil Decoy Probing Defense
- Alice BUY (`1.0` BNB eq) + Charlie DECOY (`0, 0`) → public `submissionCount == 2 >= minActiveQuorum(2)`, but encrypted `activeOrderCount == 1 < 2`:
  - `closeEpoch(3)`: [`0x8b826927…062964cb`](https://testnet.bscscan.com/tx/0x8b826927bd7f499d7fbc3f8a3264b315a037d7f563efe155ca0ca1ad062964cb)
  - Live Zama KMS Public Decrypt (`13.52s`): **`(quorumMet = false, netWbnb = 0, netUsdc = 0)`** — 0 bits leaked!
  - `finalizeEpoch(3)` (Aborted): [`0xcf95bc05…519a0e2`](https://testnet.bscscan.com/tx/0xcf95bc055ca894ae86d92c8090ee8eb7eb992674675b2837559114105519a0e2)
  - Alice 100% encrypted refund: [`0x00aab5bd…9c90908c9`](https://testnet.bscscan.com/tx/0x00aab5bd1658edfc71d843f38cd4166b11ba8dbb4acfcb6415cc5f19c90908c9)

### Live Multi-Epoch Encrypted TWAP Schedules
- **Schedule #1 (4-Epoch BUY TWAP, `0.5` BNB eq / slice):** [`0x9843c2af…10818312`](https://testnet.bscscan.com/tx/0x9843c2af3d183dac68c34d70f7e5d5434d83009ff25dbecf7da5797c10818312)
- **Schedule #2 (4-Epoch SELL TWAP, `0.5` cWBNB / slice):** [`0x3b170cb7…3ca6f406`](https://testnet.bscscan.com/tx/0x3b170cb7c0569cd0d1dd0a66e866db2258225ae9c2aa1867b00d2b573ca6f406)
- **Permissionless Slice 1 Drips into Epoch #4:** [`0x3876a11d…3d95673`](https://testnet.bscscan.com/tx/0x3876a11d1c0c0ebf8871b2b4800b8765bc17e9a9f74205b38ce43ed573d95673) · [`0x678549b7…18f13196`](https://testnet.bscscan.com/tx/0x678549b7355c914830261dd58f38ea006acf39e3aaa26332feac6f2218f13196)
- **Schedule #5 (16-Epoch BUY TWAP, `~233.09` cUSDC / slice, Epoch #9+):** [`0x5d6a4bad…446cd32d`](https://testnet.bscscan.com/tx/0x5d6a4badb3f2b56d08d7b37588a53056b0afdc35ea4ee28bd20f0f74446cd32d) · Slice 1 dripped into Epoch #9: [`0x1da7f30a…847e6ad2c`](https://testnet.bscscan.com/tx/0x1da7f30a5612550a642785579e17f80975312cecd1b9a68f0ff3185847e6ad2c)
- **Schedule #6 (16-Epoch SELL TWAP, `0.5` cWBNB / slice, Epoch #9+):** [`0x2758dc1a…26eda70e`](https://testnet.bscscan.com/tx/0x2758dc1a21bfa720e50fb4c4e13ad03ddba310daf04cf0ec2bbe541a26eda70e) *(due immediately in Epoch #9 for 1-click judge testing)*

---

## 3. Interactive Testnet Walkthrough with MetaMask / Rabby (2 Minutes)

1. Connect a wallet on **BSC Testnet (Chain ID 97)** (the app offers 1-click network switching).
2. Click the 3 one-click setup buttons in the **Testnet ERC-7984 Readiness** bar:
   - `1. MINT 2,000 cUSDC` (mints Zama official `USDCMock` and wraps into official `cUSDCMock`)
   - `2. MINT 5 cWBNB` (mints `WBNBMock` and wraps into `ConfidentialWBNB`)
   - `3. APPROVE OPERATOR` (`setOperator` on both ERC-7984 tokens)
3. Submit a `BUY`, `SELL`, or `DECOY (0, 0)` slice (or create a multi-epoch `TWAP Schedule`) — encryption runs directly in your browser via `@zama-fhe/sdk@3.10.0`.
4. After the 45-second epoch elapses, click `1. CLOSE EPOCH`, `2. FETCH KMS PROOF & FINALIZE`, and `3. CLAIM FILL / REFUND`.
   - **Testing alone?** An epoch settles only with 2 or more active wallets. Click `EXECUTE SLICE` on a due schedule to add active wallets, or submit from a second wallet. A single order is refunded in full (`Aborted`), and step 2 is skipped if nobody else submitted.
5. Open **`Audit`** to sign an EIP-712 permit and decrypt your private receipt or grant scoped single-epoch access to an auditor wallet.

---

## 4. Local Foundry FHEVM Test Suite Verification (30 Seconds)

```bash
npm install --legacy-peer-deps
forge test -vv
```

All **12/12 tests** pass (including **128/128 solvency fuzz runs**, exact HCU metering against BSC Testnet 20M/5M limits, Sybil decoy probing, single-wallet repeat-submit quorum defense, ERC-7984 over-balance griefing, forged KMS signature rejection, timeout escape hatch, and scoped auditor ACL enforcement).
