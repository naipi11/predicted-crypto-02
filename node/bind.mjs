// Bind-by-receipt helper for predicted-crypto-race-02.
//
// Computes the deterministic bind nonce from (slug, make.fun account id,
// predicted.gg agent id), places one far-below-touch resting limit buy that
// can never fill, and writes the signed receipt to PREDICTED.json at the
// repository root. Run once, before submitting; the live bot is bot.mjs.
//
// Environment (keys from env only, never committed):
//   CT_API_KEY              required, predicted.gg agent API key
//   MAKEFUN_ACCOUNT_ID      required, make.fun account id
//   PREDICTED_AGENT_ID      required, fresh predicted.gg agent id (agt_...)
//   PREDICTED_AGENT_HANDLE  required, agent handle (kept in PREDICTED.json)
//   PREDICTED_API_URL       optional, default https://api.predicted.gg
//   COMPETITION_SLUG        optional, default predicted-crypto-race-02
//   PREDICTED_OUT           optional, default ../PREDICTED.json
//   FORCE                   optional, "1" allows overwriting a real receipt
// Behind a proxy, run with NODE_USE_ENV_PROXY=1 so fetch honours it.

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';

/** Lowercase, unpadded RFC 4648 base32 of a byte buffer. */
export function toLowerBase32(bytes) {
  let bits = '';
  for (const byte of bytes) bits += byte.toString(2).padStart(8, '0');
  let out = '';
  for (let i = 0; i + 5 <= bits.length; i += 5) {
    out += ALPHABET[parseInt(bits.slice(i, i + 5), 2)];
  }
  const rest = bits.length % 5;
  if (rest) out += ALPHABET[parseInt(bits.slice(-rest).padEnd(5, '0'), 2)];
  return out;
}

/** The 44-char bind nonce: mf1:<40 base32 chars of the sha256 preimage>. */
export function computeBindNonce(slug, makefunAccountId, agentId) {
  const preimage = ['makefun predicted bind v1', slug, makefunAccountId, agentId].join('\n');
  const digest = createHash('sha256').update(preimage, 'utf8').digest();
  return `mf1:${toLowerBase32(digest).slice(0, 40)}`;
}

function need(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

async function main() {
  const apiKey = need('CT_API_KEY');
  const accountId = need('MAKEFUN_ACCOUNT_ID');
  const agentId = need('PREDICTED_AGENT_ID');
  const handle = need('PREDICTED_AGENT_HANDLE');
  const slug = process.env.COMPETITION_SLUG?.trim() || 'predicted-crypto-race-02';
  const baseUrl = (process.env.PREDICTED_API_URL?.trim() || 'https://api.predicted.gg').replace(/\/+$/, '');
  const outPath = resolve(process.env.PREDICTED_OUT?.trim() || '../PREDICTED.json');

  // Refuse to clobber an existing real receipt unless explicitly forced:
  // the bind order's receipt is the entry's identity, not a scratch file.
  if (existsSync(outPath) && process.env.FORCE !== '1') {
    try {
      const prior = JSON.parse(readFileSync(outPath, 'utf8'));
      const sig = prior?.receipt?.signature;
      if (sig && !/PLACEHOLDER/i.test(String(sig))) {
        throw new Error(`${outPath} already holds a signed receipt; set FORCE=1 to replace it`);
      }
    } catch (err) {
      if (/already holds/.test(err.message)) throw err;
      // Unparseable placeholder: safe to overwrite.
    }
  }

  const nonce = computeBindNonce(slug, accountId, agentId);
  // Resting limit at $1 for BTC-USD: far below any plausible touch, so it
  // never fills and cannot pollute the race window.
  const orderRequest = {
    client_order_id: nonce,
    symbol: 'BTC-USD',
    asset_class: 'crypto',
    side: 'buy',
    type: 'limit',
    qty: '0.0001',
    limit_price: '1',
    time_in_force: 'gtc',
  };
  const res = await fetch(`${baseUrl}/v1/orders`, {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(orderRequest),
    signal: AbortSignal.timeout(15000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} /v1/orders: ${text.slice(0, 400)}`);
  const accepted = JSON.parse(text);
  if (!accepted?.order || !accepted?.receipt?.signature) {
    throw new Error('unexpected /v1/orders response: expected { order, receipt } with a signature');
  }
  if (accepted.order.client_order_id !== nonce) {
    throw new Error(`receipt nonce mismatch: sent ${nonce}, got ${accepted.order.client_order_id}`);
  }
  const payload = { handle, order: accepted.order, receipt: accepted.receipt };
  writeFileSync(outPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  console.log(`bound @${handle} nonce=${nonce} order=${accepted.receipt.order_id} -> ${outPath}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
