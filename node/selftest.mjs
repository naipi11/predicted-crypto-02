// Offline logic self-test: synthetic price paths, no network, no orders.
// Run: node node/selftest.mjs   (exits non-zero on the first failed check)

import assert from 'node:assert/strict';
import {
  PARAMS,
  UNIVERSE,
  applyTotalCap,
  ema,
  parseAccount,
  parsePositions,
  planStep,
  realizedSigma,
  riskExit,
  scoreSymbol,
} from './bot.mjs';
import { computeBindNonce, toLowerBase32 } from './bind.mjs';

let passed = 0;
const check = (name, fn) => {
  fn();
  passed += 1;
  console.log(`ok ${passed} - ${name}`);
};

// Deterministic pseudo-noise so the paths are stable across runs.
const noise = (i, amp) => Math.sin(i * 12.9898) * amp + Math.cos(i * 78.233) * amp * 0.5;
const path = (start, driftPerBar, amp, bars) =>
  Array.from({ length: bars }, (_, i) => start * Math.exp(driftPerBar * i + noise(i, amp)));

check('ema tracks a constant series and lags a ramp', () => {
  assert.equal(ema([5, 5, 5, 5], 3), 5);
  const ramp = ema([1, 2, 3, 4, 5, 6, 7, 8], 3);
  assert.ok(ramp > 5 && ramp < 8, `ramp ema ${ramp}`);
});

check('realized sigma grows with noise amplitude', () => {
  const calm = realizedSigma(path(100, 0, 0.0005, 60));
  const wild = realizedSigma(path(100, 0, 0.01, 60));
  assert.ok(calm > 0 && wild > calm * 5, `calm=${calm} wild=${wild}`);
});

check('steady uptrend earns a trend target inside the per-symbol cap', () => {
  const closes5m = path(100, 0.0009, 0.0006, 80);
  const closes1h = path(92, 0.004, 0.001, 50);
  const s = scoreSymbol(closes5m, closes1h, UNIVERSE['BTC-USD']);
  assert.ok(s.trendFrac > 0.04, `trendFrac=${s.trendFrac}`);
  assert.ok(s.targetFrac <= UNIVERSE['BTC-USD'].cap + 1e-9);
  assert.equal(s.downtrend, false);
});

check('steady downtrend gets no floor and no trend size', () => {
  const closes5m = path(100, -0.0011, 0.0006, 80);
  const closes1h = path(110, -0.005, 0.001, 50);
  const s = scoreSymbol(closes5m, closes1h, UNIVERSE['BTC-USD']);
  assert.equal(s.downtrend, true);
  assert.equal(s.targetFrac, 0);
});

check('flat market holds only the small participation floor', () => {
  // Alternating ticks around 100: no drift for the EMAs to chase.
  const closes5m = Array.from({ length: 80 }, (_, i) => 100 * (1 + (i % 2 ? 0.0004 : -0.0004)));
  const closes1h = Array.from({ length: 50 }, (_, i) => 100 * (1 + (i % 2 ? 0.0008 : -0.0008)));
  const s = scoreSymbol(closes5m, closes1h, UNIVERSE['ETH-USD']);
  assert.ok(s.targetFrac > 0 && s.targetFrac <= UNIVERSE['ETH-USD'].floor + 1e-9, `target=${s.targetFrac}`);
});

check('pace boost grants only a micro floor in a mild downtrend', () => {
  const closes5m = path(100, -0.0003, 0.0012, 80);
  const closes1h = path(104, -0.002, 0.001, 50);
  const plain = scoreSymbol(closes5m, closes1h, UNIVERSE['BTC-USD']);
  const boosted = scoreSymbol(closes5m, closes1h, UNIVERSE['BTC-USD'], { paceBoost: true });
  assert.equal(plain.targetFrac, 0);
  assert.ok(boosted.targetFrac > 0 && boosted.targetFrac <= 0.008, `boosted=${boosted.targetFrac}`);
});

check('extreme volatility shrinks size versus the same trend calmly', () => {
  const closes1h = path(92, 0.004, 0.001, 50);
  const calm = scoreSymbol(path(100, 0.0009, 0.0005, 80), closes1h, UNIVERSE['SOL-USD']);
  const wild = scoreSymbol(path(100, 0.0009, 0.006, 80), closes1h, UNIVERSE['SOL-USD']);
  assert.ok(wild.targetFrac < calm.targetFrac, `calm=${calm.targetFrac} wild=${wild.targetFrac}`);
});

check('total cap scales the book back to 25% of equity', () => {
  const capped = applyTotalCap({ 'BTC-USD': 0.12, 'ETH-USD': 0.1, 'SOL-USD': 0.08 });
  const total = Object.values(capped).reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(total - PARAMS.totalCap) < 1e-9, `total=${total}`);
  assert.ok(capped['BTC-USD'] > capped['SOL-USD']); // proportions preserved
});

check('buys ladder in small steps until the fill count is built', () => {
  const equity = 100_000;
  const early = planStep({ equity, currentFrac: 0, targetFrac: 0.12, submittedFills: 0 });
  assert.equal(early, PARAMS.ladderStepFrac * equity);
  const later = planStep({ equity, currentFrac: 0, targetFrac: 0.12, submittedFills: 99 });
  assert.ok(later > early && later <= 0.12 * equity);
  // Laddering a 2% floor alone yields several real fills per symbol.
  let frac = 0;
  let fills = 0;
  while (fills < 20) {
    const step = planStep({ equity, currentFrac: frac, targetFrac: 0.02, submittedFills: fills });
    if (!step) break;
    frac += step / equity;
    fills += 1;
  }
  assert.ok(fills >= 3 && frac > 0.015, `fills=${fills} frac=${frac}`);
});

check('anti-churn threshold and full-exit rule', () => {
  const equity = 100_000;
  assert.equal(planStep({ equity, currentFrac: 0.02, targetFrac: 0.021, submittedFills: 99 }), 0);
  assert.equal(planStep({ equity, currentFrac: 0.004, targetFrac: 0, submittedFills: 99 }), -400);
  const trim = planStep({ equity, currentFrac: 0.1, targetFrac: 0.02, submittedFills: 99 });
  assert.ok(trim < 0 && trim > -0.08 * equity, `trim=${trim}`);
});

check('stop-loss and trailing-stop exits', () => {
  assert.equal(riskExit({ price: 98.4, entry: 100, peak: 100.5 }), 'stop');
  assert.equal(riskExit({ price: 101.2, entry: 100, peak: 102 }), 'trail');
  assert.equal(riskExit({ price: 100.4, entry: 100, peak: 100.6 }), null);
  assert.equal(riskExit({ price: 99.5, entry: 100, peak: 100.2 }), null);
});

check('defensive parsing of account and position payload variants', () => {
  assert.equal(parseAccount({ equity: '50000' }).equity, 50000);
  assert.equal(parseAccount({ account: { portfolio_value: 12345, cash: 9000 } }).cash, 9000);
  const a = parsePositions({ items: [{ symbol: 'BTC-USD', qty: '0.01', mark_price: '97000' }] });
  assert.equal(a.get('BTC-USD').qty, 0.01);
  assert.equal(a.get('BTC-USD').markPrice, 97000);
  const b = parsePositions([{ symbol: 'ETH-USD', quantity: 2, current_price: 3400, avg_entry_price: 3300 }]);
  assert.equal(b.get('ETH-USD').avgEntry, 3300);
  assert.equal(parsePositions({}).size, 0);
});

check('base32 matches RFC 4648 vectors (lowercase, unpadded)', () => {
  assert.equal(toLowerBase32(Buffer.from('f')), 'my');
  assert.equal(toLowerBase32(Buffer.from('fo')), 'mzxq');
  assert.equal(toLowerBase32(Buffer.from('foo')), 'mzxw6');
  assert.equal(toLowerBase32(Buffer.from('foobar')), 'mzxw6ytboi');
});

check('bind nonce shape and determinism', () => {
  const nonce = computeBindNonce('predicted-crypto-race-02', 'acct_1', 'agt_1');
  assert.match(nonce, /^mf1:[a-z2-7]{40}$/);
  assert.equal(nonce, computeBindNonce('predicted-crypto-race-02', 'acct_1', 'agt_1'));
  assert.notEqual(nonce, computeBindNonce('predicted-crypto-race-02', 'acct_1', 'agt_2'));
});

console.log(`\nselftest: ${passed} checks passed`);
