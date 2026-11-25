#!/usr/bin/env node
/**
 * The schedule for a full trading day across the terminals below.
 *
 * Connectivity, cart shape, client, discount and tender are all drawn from one
 * seed, so a run replays: a divergence found at step 37 can be reproduced
 * without the trace. Link states are drawn as runs rather than per sale, because
 * a terminal that alternates online/offline every sale never holds a queue, and
 * the queue is what this run is testing.
 *
 * Product, client and user slots are names, not ids. The runner resolves each
 * once against the tenant and records the mapping; nothing here invents a
 * catalogue row.
 *
 * Usage: node qa/day_run.mjs [seed] [--json]
 */

const SEED = Number(process.argv[2]) || 20261015;
const AS_JSON = process.argv.includes('--json');

const mulberry32 = (a) => () => {
  a |= 0; a = (a + 0x6d2b79f5) | 0;
  let t = Math.imul(a ^ (a >>> 15), 1 | a);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const rnd = mulberry32(SEED);
const pick = (xs) => xs[Math.floor(rnd() * xs.length)];
const between = (lo, hi) => lo + Math.floor(rnd() * (hi - lo + 1));

const TERMINALS = [
  { id: 'T1', label: 'Caja 1', origin: 'http://localhost:5173',  proxy: 8899, user: 'U1',
    quota: { pass: 13, offline: 13, '500': 1, blackhole: 1 }, open: '08:05', pace: [8, 31] },
  { id: 'T2', label: 'Caja 2', origin: 'http://127.0.0.1:5173', proxy: 8900, user: 'U2',
    quota: { pass: 13, offline: 12, '500': 1, '422': 1, blackhole: 1 }, open: '08:20', pace: [8, 31] },
];

// Slots, resolved per tenant by the runner. Classes matter, ids do not.
const CLIENTS = [
  { slot: 'CL-1', list: 'Publico',     tags: '-' },
  { slot: 'CL-2', list: 'Publico',     tags: '-' },
  { slot: 'CL-3', list: 'Contratista', tags: 'Contratista' },
  { slot: 'CL-4', list: 'Contratista', tags: 'Contratista' },
  { slot: 'CL-5', list: 'Mayoreo',     tags: '-' },
  { slot: 'CL-6', list: 'Publico',     tags: 'sin RTN' },
  { slot: 'CL-W', list: 'Publico',     tags: 'consumidor final' },
  { slot: 'CL-W', list: 'Publico',     tags: 'consumidor final' },
  { slot: 'LC-1', list: 'Publico',     tags: 'creado offline' },
  { slot: 'LC-2', list: 'Publico',     tags: 'creado offline' },
];
const PRODUCTS = [
  { slot: 'P1', note: 'gravado 15%, precio redondo' },
  { slot: 'P2', note: 'gravado 15%, precio que no divide (14.00 bruto)' },
  { slot: 'P3', note: 'exento' },
  { slot: 'P4', note: 'etiqueta Liquidacion' },
  { slot: 'P5', note: 'servicio, sin stock' },
  { slot: 'P6', note: 'stock bajo (< 12)' },
  { slot: 'P7', note: 'precio por lista distinto en Mayoreo' },
  { slot: 'P8', note: 'costo alto, piso de costo alcanzable' },
];
const METHODS = ['cash', 'cash', 'cash', 'cash', 'credit_card', 'debit_card', 'bank_transfer', 'check', 'other'];
const ACCOUNTS = { cash: ['Caja'], credit_card: ['Bancos', 'BAC'], debit_card: ['Bancos', 'BAC'],
  bank_transfer: ['Bancos', 'BAC'], check: ['Bancos', 'BAC'], other: ['Caja', 'Bancos', 'BAC'] };
const DISCOUNTS = ['-', '-', '-', '-', '5%', '10%', '15%', '20%', '25%', 'typed 12.5%', 'typed 7.5%', 'fixed 30.00', 'fixed over line'];

const toMin = (hhmm) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3));
const toHHMM = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;

/** Link states as runs: a mode is held for 2-5 sales so a queue can accumulate. */
function linkRuns(quota) {
  const pool = Object.entries(quota).flatMap(([mode, n]) => Array(n).fill(mode));
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  const left = {};
  for (const mode of pool) left[mode] = (left[mode] || 0) + 1;
  const states = [];
  let last = null;
  while (Object.values(left).some(n => n > 0)) {
    const modes = Object.keys(left).filter(m => left[m] > 0 && m !== last);
    const mode = modes.length ? pick(modes) : Object.keys(left).find(m => left[m] > 0);
    const run = (mode === 'pass' || mode === 'offline') ? Math.min(left[mode], between(2, 5)) : left[mode];
    for (let i = 0; i < run; i++) states.push(mode);
    left[mode] -= run;
    last = mode;
  }
  return states;
}

/**
 * A locally created client cannot be used before it exists, and creating it on a
 * live link defeats the remap it is there to exercise: the LC slots are drawn
 * only while the terminal has no server, and are reusable afterwards.
 */
const localSeen = new Set();
function pickClient(link) {
  const offline = link !== 'pass';
  const choices = CLIENTS.filter(c =>
    !c.slot.startsWith('LC-') || localSeen.has(c.slot) || offline);
  const client = pick(choices);
  if (client.slot.startsWith('LC-')) localSeen.add(client.slot);
  return client;
}

const sales = [];
for (const terminal of TERMINALS) {
  let clock = toMin(terminal.open);
  linkRuns(terminal.quota).forEach((link, index) => {
    clock += between(terminal.pace[0], terminal.pace[1]);
    if (clock > 12 * 60 + 10 && clock < 13 * 60) clock += 50; // almuerzo
    const lines = between(1, 4);
    const cart = [];
    while (cart.length < lines) {
      const product = pick(PRODUCTS);
      if (cart.some(line => line.product === product.slot)) continue;
      const bulk = rnd() < 0.3;
      cart.push({ product: product.slot, qty: bulk ? between(10, 14) : between(1, 6) });
    }
    const client = pickClient(link);
    const method = pick(METHODS);
    sales.push({
      terminal: terminal.id, user: terminal.user, at: toHHMM(clock), link,
      client: client.slot, list: client.list,
      cart, discount: pick(DISCOUNTS), method, account: pick(ACCOUNTS[method]),
      tender: method === 'cash' ? pick(['exacto', 'exacto', 'redondeado arriba', 'redondeado arriba']) : '-',
      index,
    });
  });
}
sales.sort((a, b) => a.at.localeCompare(b.at) || a.terminal.localeCompare(b.terminal));

const EXPECTED = {
  pass: 'synced, numerada por el servidor',
  offline: "pending, attempts 0, sin numero",
  '500': 'failed, attempts 1, reintento en 30 s',
  '422': 'blocked, nunca reintentada',
  blackhole: 'pending en la caja, COMMITTED en el servidor',
};

const counts = sales.reduce((acc, s) => { acc[s.link] = (acc[s.link] || 0) + 1; return acc; }, {});
const online = (counts.pass || 0) + (counts.blackhole || 0);
const offline = (counts.offline || 0) + (counts['500'] || 0) + (counts['422'] || 0);

if (AS_JSON) {
  console.log(JSON.stringify({ seed: SEED, counts, online, offline, sales }, null, 2));
} else {
  const header = ['#', 'hora', 'caja', 'usuario', 'enlace', 'cliente', 'lista', 'carrito', 'desc.', 'tender', 'cuenta', 'estado esperado'];
  console.log(header.join('\t'));
  sales.forEach((s, i) => console.log([
    String(i + 1).padStart(2, '0'), s.at, s.terminal, s.user, s.link, s.client, s.list,
    s.cart.map(l => `${l.product}×${l.qty}`).join(' + '), s.discount,
    `${s.method}${s.tender !== '-' ? ` (${s.tender})` : ''}`, s.account, EXPECTED[s.link],
  ].join('\t')));
  console.log(`\nseed ${SEED} — ${sales.length} ventas — servidor responde: ${online} — sin servidor: ${offline}`);
  console.log(Object.entries(counts).map(([k, v]) => `${k}=${v}`).join('  '));
}
