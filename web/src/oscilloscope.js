/**
 * Antiphase Signal Analyzer (Precision Laboratory DSP Renderer — v3 / 4B)
 * Left domain  (T-180s -> T-0s): Encrypted opposing BUY (+0 deg gold) and SELL (180 deg emerald) waves.
 * Center band  (T-0s BATCH):     Flat 2D diagonal-hatched ZAMA FHE CIPHERTEXT BOUNDARY.
 * Right domain (+60s -> +120s):  Crisp pure-white public net residual output (flatline at 0.0 on 100% CoW).
 */
export function initOscilloscope() {
  const canvas = document.getElementById("wave-canvas");
  if (!canvas) return null;
  const ctx = canvas.getContext("2d");

  const buySlider = document.getElementById("sim-buy");
  const sellSlider = document.getElementById("sim-sell");
  const buyValEl = document.getElementById("sim-buy-val");
  const sellValEl = document.getElementById("sim-sell-val");
  const matchPctEl = document.getElementById("scope-match-pct");
  const netBadgeEl = document.getElementById("scope-net-badge");
  const cmpPublicEl = document.getElementById("cmp-public");
  const cmpAntiEl = document.getElementById("cmp-anti");
  const presetBtns = Array.from(document.querySelectorAll("[data-preset]"));

  const state = {
    buyUsd: 1000,
    sellUsd: 1000,
    displayBuy: 1000,
    displaySell: 1000,
    sybilMode: false,
    phase: 0,
  };

  function fmtUsd(v) {
    return "$" + Number(v).toLocaleString("en-US", { maximumFractionDigits: 0 });
  }

  function updateReadouts() {
    const buy = state.buyUsd;
    const sell = state.sellUsd;
    if (buyValEl) buyValEl.textContent = fmtUsd(buy);
    if (sellValEl) sellValEl.textContent = fmtUsd(sell);

    if (state.sybilMode) {
      if (matchPctEl) matchPctEl.textContent = "QUORUM = 1/2 · SYBIL DECOYS IGNORED";
      if (netBadgeEl) {
        netBadgeEl.textContent = "MASKED PUBLIC OUTPUT: (false, $0.00)";
        netBadgeEl.style.color = "#e26d5a";
      }
      if (cmpPublicEl) cmpPublicEl.textContent = `Public AMM: ${fmtUsd(buy)} single order exposed`;
      if (cmpAntiEl) cmpAntiEl.textContent = "Antiphase: Masked to $0.00 · 100% private refund";
      return;
    }

    const gross = buy + sell;
    const matched = Math.min(buy, sell);
    const cowVolume = matched * 2;
    const net = Math.abs(buy - sell);
    const matchPct = gross > 0 ? (cowVolume / gross) * 100 : 100;
    const dir = buy > sell ? "NET BUY" : sell > buy ? "NET SELL" : "FLAT";

    if (matchPctEl) matchPctEl.textContent = `${matchPct.toFixed(1)}% CANCELLED IN FHE`;
    if (netBadgeEl) {
      netBadgeEl.textContent =
        net === 0
          ? "NET PUBLIC OUTPUT: $0.00 | 0 RESERVE TOUCH"
          : `PUBLIC RESIDUAL: ${dir} ${fmtUsd(net)}`;
      netBadgeEl.style.color = net === 0 ? "#f7f7f5" : "#eab308";
    }

    const estPublicLoss = gross * 0.007;
    if (cmpPublicEl) {
      cmpPublicEl.textContent = `Public AMM: ${fmtUsd(gross)} exposed (~$${estPublicLoss.toFixed(2)} illustrative 70bps MEV)`;
    }
    if (cmpAntiEl) {
      cmpAntiEl.textContent =
        net === 0
          ? "Antiphase: $0 leaked · 0% CoW impact · 0 Reserve tx"
          : `Antiphase: ${fmtUsd(cowVolume)} matched privately · ${fmtUsd(net)} to Reserve`;
    }
  }

  function applyPreset(name) {
    presetBtns.forEach((b) => b.classList.toggle("active", b.dataset.preset === name));
    state.sybilMode = false;
    if (name === "cow100") {
      state.buyUsd = 1000;
      state.sellUsd = 1000;
    } else if (name === "partial") {
      state.buyUsd = 2500;
      state.sellUsd = 1000;
    } else if (name === "sybil") {
      state.buyUsd = 1500;
      state.sellUsd = 0;
      state.sybilMode = true;
    }
    if (buySlider) buySlider.value = String(state.buyUsd);
    if (sellSlider) sellSlider.value = String(state.sellUsd);
    updateReadouts();
  }

  buySlider?.addEventListener("input", () => {
    state.sybilMode = false;
    presetBtns.forEach((b) => b.classList.remove("active"));
    state.buyUsd = Number(buySlider.value);
    updateReadouts();
  });

  sellSlider?.addEventListener("input", () => {
    state.sybilMode = false;
    presetBtns.forEach((b) => b.classList.remove("active"));
    state.sellUsd = Number(sellSlider.value);
    updateReadouts();
  });

  presetBtns.forEach((btn) => {
    btn.addEventListener("click", () => applyPreset(btn.dataset.preset));
  });

  function resize() {
    const rect = canvas.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(300, Math.floor(rect.width));
    const h = w < 540 ? 210 : 256;
    if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
      canvas.width = w * dpr;
      canvas.height = h * dpr;
      canvas.style.height = `${h}px`;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { w, h };
  }

  function render() {
    const { w, h } = resize();
    const compact = w < 640;

    state.displayBuy += (state.buyUsd - state.displayBuy) * 0.14;
    state.displaySell += (state.sellUsd - state.displaySell) * 0.14;
    state.phase += 0.022;

    ctx.clearRect(0, 0, w, h);

    const padL = compact ? 34 : 48;
    const padR = compact ? 12 : 20;
    const padT = 18;
    const padB = 28;
    const plotW = w - padL - padR;
    const plotH = h - padT - padB;
    const midY = padT + plotH / 2;

    // Boundary band at ~50% of plot width
    const bandW = compact ? 42 : 66;
    const bandCenter = padL + plotW * 0.5;
    const bandL = bandCenter - bandW / 2;
    const bandR = bandCenter + bandW / 2;

    // 1. Calibrated Horizontal Reference Grid (+1.0, +0.5, 0.0, -0.5, -1.0)
    const yLevels = [
      { label: "+1.0", frac: -1.0 },
      { label: "+0.5", frac: -0.5 },
      { label: "0.0", frac: 0.0 },
      { label: "-0.5", frac: 0.5 },
      { label: "-1.0", frac: 1.0 },
    ];
    ctx.font = '400 10px "IBM Plex Mono", monospace';
    ctx.textBaseline = "middle";
    for (const lv of yLevels) {
      const y = midY + lv.frac * (plotH * 0.44);
      ctx.strokeStyle = lv.frac === 0 ? "rgba(255, 255, 255, 0.11)" : "rgba(255, 255, 255, 0.04)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(padL, y);
      ctx.lineTo(w - padR, y);
      ctx.stroke();

      ctx.fillStyle = lv.frac === 0 ? "rgba(247, 247, 245, 0.55)" : "rgba(138, 147, 159, 0.52)";
      ctx.textAlign = "right";
      ctx.fillText(lv.label, padL - 8, y);
    }

    // 2. Calibrated Vertical Time-Domain Grid
    const xTicks = compact
      ? [
          { label: "T-180s", f: 0.0 },
          { label: "T-90s", f: 0.25 },
          { label: "T-0s", f: 0.5 },
          { label: "+60s", f: 0.75 },
          { label: "+120s", f: 1.0 },
        ]
      : [
          { label: "T-180s", f: 0.0 },
          { label: "T-120s", f: 0.166 },
          { label: "T-60s", f: 0.333 },
          { label: "T-0s (BATCH)", f: 0.5 },
          { label: "+60s", f: 0.666 },
          { label: "+120s", f: 0.833 },
          { label: "+180s", f: 1.0 },
        ];
    ctx.textBaseline = "top";
    for (const xt of xTicks) {
      const x = padL + xt.f * plotW;
      ctx.strokeStyle = "rgba(255, 255, 255, 0.038)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x, padT);
      ctx.lineTo(x, padT + plotH);
      ctx.stroke();

      ctx.fillStyle = xt.f === 0.5 ? "rgba(247, 247, 245, 0.62)" : "rgba(138, 147, 159, 0.55)";
      ctx.textAlign = xt.f === 0 ? "left" : xt.f === 1 ? "right" : "center";
      ctx.fillText(xt.label, x, padT + plotH + 8);
    }

    // 3. Amplitude Scaling
    const maxAmp = plotH * 0.4;
    const scaleAmp = (v) => (v <= 0 ? 0 : Math.pow(Math.min(v, 5000) / 5000, 0.58) * maxAmp);
    const buyAmp = scaleAmp(state.displayBuy);
    const sellAmp = scaleAmp(state.displaySell);
    const rawDiff = state.displayBuy - state.displaySell;
    const netAmp = state.sybilMode
      ? 0
      : rawDiff === 0
      ? 0
      : Math.sign(rawDiff) * scaleAmp(Math.abs(rawDiff));

    // Left-domain wave sampler (t in [0, 1] from padL to bandL)
    const leftW = Math.max(40, bandL - padL);
    const sampleLeft = (t, amp, phaseOffset) => {
      // Smooth slight taper entering the ciphertext boundary
      const taper = 1 - Math.pow(t, 6) * 0.55;
      const harmonic = 0.86 * Math.sin(t * Math.PI * 3.4 - state.phase + phaseOffset) +
        0.14 * Math.sin(t * Math.PI * 6.8 - state.phase * 1.3 + phaseOffset);
      return midY - harmonic * amp * taper;
    };

    // Subtle vertical cancellation ticks between opposing BUY and SELL waves
    const overlapAmp = Math.min(buyAmp, sellAmp);
    if (overlapAmp > 2 && !state.sybilMode) {
      ctx.save();
      ctx.strokeStyle = "rgba(247, 247, 245, 0.055)";
      ctx.lineWidth = 1;
      const cols = compact ? 14 : 26;
      for (let i = 1; i < cols; i++) {
        const t = i / cols;
        const x = padL + t * leftW;
        const yB = sampleLeft(t, overlapAmp, 0);
        const yS = sampleLeft(t, overlapAmp, Math.PI);
        ctx.beginPath();
        ctx.moveTo(x, yB);
        ctx.lineTo(x, yS);
        ctx.stroke();
      }
      ctx.restore();
    }

    // Draw Left Wave Helper (clean 2D flat vector, zero neon bloom)
    const drawLeftWave = (amp, phaseOffset, strokeColor, fillColor) => {
      if (amp <= 0.4) return;
      const steps = 140;
      ctx.save();
      ctx.beginPath();
      ctx.moveTo(padL, midY);
      for (let i = 0; i <= steps; i++) {
        const t = i / steps;
        ctx.lineTo(padL + t * leftW, sampleLeft(t, amp, phaseOffset));
      }
      ctx.lineTo(bandL, midY);
      ctx.closePath();
      ctx.fillStyle = fillColor;
      ctx.fill();

      ctx.beginPath();
      for (let i = 0; i <= steps; i++) {
        const t = i / steps;
        const x = padL + t * leftW;
        const y = sampleLeft(t, amp, phaseOffset);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.strokeStyle = strokeColor;
      ctx.lineWidth = 1.85;
      ctx.stroke();
      ctx.restore();
    };

    // Gold BUY (+0 deg) & Clinical Emerald SELL (180 deg)
    drawLeftWave(buyAmp, 0, "#eab308", "rgba(234, 179, 8, 0.045)");
    drawLeftWave(sellAmp, Math.PI, "#10b981", "rgba(16, 185, 129, 0.045)");

    // Crisp flat BUY / SELL wave labels on left
    ctx.save();
    ctx.font = '600 10px "IBM Plex Mono", monospace';
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.fillStyle = "#eab308";
    ctx.fillText("BUY  +0°", padL + 8, padT + 14);
    ctx.fillStyle = "#10b981";
    ctx.fillText("SELL 180°", padL + 8, padT + plotH - 14);
    ctx.restore();

    // 4. Center Signature Band: ZAMA FHE CIPHERTEXT BOUNDARY (Flat 2D Diagonal Architectural Hatching)
    ctx.save();
    ctx.fillStyle = "#0e1013";
    ctx.fillRect(bandL, padT, bandW, plotH);

    // Clip to band for diagonal 45-degree technical hatching
    ctx.beginPath();
    ctx.rect(bandL, padT, bandW, plotH);
    ctx.clip();
    ctx.strokeStyle = "rgba(255, 255, 255, 0.065)";
    ctx.lineWidth = 1;
    const step = 9;
    for (let d = -plotH; d < bandW + plotH; d += step) {
      ctx.beginPath();
      ctx.moveTo(bandL + d, padT + plotH);
      ctx.lineTo(bandL + d + plotH, padT);
      ctx.stroke();
    }
    ctx.restore();

    // Crisp 1px vertical bounding hairlines
    ctx.strokeStyle = "rgba(255, 255, 255, 0.16)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(bandL + 0.5, padT);
    ctx.lineTo(bandL + 0.5, padT + plotH);
    ctx.moveTo(bandR - 0.5, padT);
    ctx.lineTo(bandR - 0.5, padT + plotH);
    ctx.stroke();

    // Vertical monospace boundary label with solid dark backing for crisp legibility
    ctx.save();
    ctx.translate(bandCenter, midY);
    ctx.rotate(-Math.PI / 2);
    const bandText = compact ? "FHE BOUNDARY" : "ZAMA FHE CIPHERTEXT BOUNDARY";
    ctx.font = '500 9.5px "IBM Plex Mono", monospace';
    const bTw = ctx.measureText(bandText).width;
    ctx.fillStyle = "rgba(12, 13, 15, 0.92)";
    ctx.fillRect(-bTw / 2 - 8, -8, bTw + 16, 16);
    ctx.fillStyle = "rgba(247, 247, 245, 0.72)";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(bandText, 0, 0);
    ctx.restore();

    // 5. Right Domain (bandR -> w - padR): Public On-Chain Output Beam
    const rightW = Math.max(40, w - padR - bandR);
    const isZero = Math.abs(netAmp) < 1.2;
    const outColor = state.sybilMode ? "#e26d5a" : isZero ? "#f7f7f5" : "#eab308";

    ctx.save();
    ctx.beginPath();
    const rSteps = 120;
    for (let i = 0; i <= rSteps; i++) {
      const t = i / rSteps;
      const x = bandR + t * rightW;
      // Ramp gently out of the boundary when residual != 0
      const ramp = Math.min(1, t * 5);
      const y = isZero
        ? midY
        : midY - Math.sin(t * Math.PI * 3.0 - state.phase) * netAmp * 0.78 * ramp;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.strokeStyle = outColor;
    ctx.lineWidth = isZero ? 1.8 : 1.9;
    ctx.stroke();
    ctx.restore();

    // Crisp inline center readout breaking the right output line (signature 4B look!)
    const rightMidX = bandR + rightW * 0.5;
    const netAbs = Math.abs(state.buyUsd - state.sellUsd);
    const outLabel = state.sybilMode
      ? "MASKED ABORT: (false, $0.00)"
      : netAbs === 0
      ? compact
        ? "NET PUBLIC: $0.00"
        : "NET PUBLIC OUTPUT: $0.00  |  0 RESERVE TOUCH"
      : compact
      ? `RESIDUAL: ${fmtUsd(netAbs)}`
      : `PUBLIC RESIDUAL: ${state.buyUsd > state.sellUsd ? "BUY" : "SELL"} ${fmtUsd(netAbs)}  |  NET ONLY`;

    ctx.save();
    ctx.font = '500 10px "IBM Plex Mono", monospace';
    const oTw = ctx.measureText(outLabel).width;
    const boxW = Math.min(rightW - 12, oTw + 18);
    const boxY = isZero ? midY : padT + 14;
    ctx.fillStyle = "#0c0d0f";
    ctx.fillRect(rightMidX - boxW / 2, boxY - 10, boxW, 20);
    if (!isZero) {
      ctx.strokeStyle = "rgba(255, 255, 255, 0.14)";
      ctx.lineWidth = 1;
      ctx.strokeRect(rightMidX - boxW / 2, boxY - 10, boxW, 20);
    }
    ctx.fillStyle = state.sybilMode ? "#e26d5a" : isZero ? "#f7f7f5" : "#eab308";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(outLabel, rightMidX, boxY, boxW - 8);
    ctx.restore();

    requestAnimationFrame(render);
  }

  updateReadouts();
  requestAnimationFrame(render);

  return { applyPreset };
}
