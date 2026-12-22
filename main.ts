// Sandbox entrypoint for predicted-crypto-race-02 (Node 22, stdlib only).
//
// The sandbox runs offline with no secrets; its only job is to hand the
// signed bind receipt to the grader: copy PREDICTED.json from the repo root
// (/bot in the sandbox) to /output/PREDICTED.json. The live trading bot in
// node/bot.mjs runs on the entrant's own machine during the race window.
//
// Local runs are supported too: when /bot or /output do not exist, fall back
// to this file's directory and ./output. MAKEFUN_BOT_DIR / MAKEFUN_OUTPUT_DIR
// override both locations explicitly.

import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const sourceDir =
  process.env.MAKEFUN_BOT_DIR ?? (existsSync(join('/bot', 'PREDICTED.json')) ? '/bot' : here);
const outputDir =
  process.env.MAKEFUN_OUTPUT_DIR ?? (existsSync('/output') ? '/output' : join(here, 'output'));

mkdirSync(outputDir, { recursive: true });
try {
  copyFileSync(join(sourceDir, 'PREDICTED.json'), join(outputDir, 'PREDICTED.json'));
} catch (err) {
  console.error(`could not copy PREDICTED.json from ${sourceDir}: ${(err as Error).message}`);
  process.exit(1);
}
console.log(`PREDICTED.json copied ${sourceDir} -> ${outputDir}`);
