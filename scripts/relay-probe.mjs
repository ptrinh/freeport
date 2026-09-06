#!/usr/bin/env node
// Probe every relay in DEFAULT_RELAYS (packages/protocol/src/constants.ts) over a
// real WebSocket: connect, send a REQ, wait for EOSE/EVENT/NOTICE.
// Meant to be run from inside mainland China with VPN OFF to see which relays
// are actually reachable behind the GFW.
//
//   node scripts/relay-probe.mjs            # probe DEFAULT_RELAYS
//   node scripts/relay-probe.mjs wss://a wss://b   # probe specific relays
//   TIMEOUT_MS=15000 node scripts/relay-probe.mjs  # slower networks
//
// Requires Node >= 22 (global WebSocket).

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const TIMEOUT_MS = Number(process.env.TIMEOUT_MS ?? 10_000);
const here = dirname(fileURLToPath(import.meta.url));

function relaysFromConstants() {
  const src = readFileSync(join(here, '../packages/protocol/src/constants.ts'), 'utf8');
  const block = src.match(/export const DEFAULT_RELAYS = \[([\s\S]*?)\];/)?.[1] ?? '';
  return [...block.matchAll(/'(wss?:\/\/[^']+)'/g)].map((m) => m[1]);
}

const relays = process.argv.slice(2).length ? process.argv.slice(2) : relaysFromConstants();
if (!relays.length) { console.error('no relays to probe'); process.exit(2); }

function probe(url) {
  return new Promise((resolve) => {
    const t0 = performance.now();
    let connectMs = null;
    let done = false;
    const finish = (status, detail = '') => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { ws.close(); } catch { /* ignore */ }
      resolve({ url, status, connectMs, totalMs: Math.round(performance.now() - t0), detail });
    };
    const timer = setTimeout(() => finish(connectMs == null ? 'TIMEOUT(connect)' : 'TIMEOUT(no EOSE)'), TIMEOUT_MS);

    let ws;
    try { ws = new WebSocket(url); } catch (e) { return finish('ERROR', String(e.message ?? e)); }

    ws.onopen = () => {
      connectMs = Math.round(performance.now() - t0);
      ws.send(JSON.stringify(['REQ', 'probe', { kinds: [1], limit: 1 }]));
    };
    ws.onmessage = (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg[0] === 'EOSE' || msg[0] === 'EVENT') finish('OK', msg[0]);
      else if (msg[0] === 'NOTICE' || msg[0] === 'CLOSED') finish('REFUSED', String(msg[msg.length - 1]).slice(0, 80));
    };
    ws.onerror = (e) => finish('ERROR', String(e?.message ?? e?.error?.message ?? 'socket error').slice(0, 80));
    ws.onclose = (e) => finish(connectMs == null ? 'CLOSED(before open)' : 'CLOSED', `code ${e.code}`);
  });
}

console.log(`Probing ${relays.length} relays, timeout ${TIMEOUT_MS}ms each (parallel)\n`);
const results = await Promise.all(relays.map(probe));

const pad = (s, n) => String(s).padEnd(n);
console.log(pad('RELAY', 34), pad('STATUS', 20), pad('CONNECT', 9), pad('TOTAL', 8), 'DETAIL');
for (const r of results) {
  console.log(pad(r.url, 34), pad(r.status, 20), pad(r.connectMs == null ? '-' : r.connectMs + 'ms', 9), pad(r.totalMs + 'ms', 8), r.detail);
}
const ok = results.filter((r) => r.status === 'OK');
console.log(`\n${ok.length}/${results.length} reachable. Fastest: ${ok.sort((a, b) => a.connectMs - b.connectMs).slice(0, 3).map((r) => r.url).join(', ') || 'none'}`);
process.exit(ok.length ? 0 : 1);
