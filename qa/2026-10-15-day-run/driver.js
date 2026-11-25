/**
 * Rings one ledger row through the till's own React state and checkout handler.
 *
 * Composition lives here rather than in the app: the bridge hands over setters
 * and `handleCheckoutSubmit`, and this walks them in the order a cashier does.
 * Nothing here recomputes a price — the total read back is the till's own, so a
 * divergence from preview() is still the pricing port's and not the harness's.
 *
 * The handle re-registers on every render, so it is re-read after each flush:
 * a stale handle would submit against the state of the previous sale.
 */
window.__ring = async (spec) => {
  const flush = () => new Promise((r) => setTimeout(r, spec.settle ?? 260));
  const pos = () => window.__till.pos();
  if (!pos()) throw new Error('No till handle registered — is the POS screen mounted?');

  const db = await new Promise((res) => { const r = indexedDB.open('HondukashLocalDB'); r.onsuccess = () => res(r.result); });
  const getProduct = (id) => new Promise((res) => { const q = db.transaction('products', 'readonly').objectStore('products').get(id); q.onsuccess = () => res(q.result); });

  const products = await Promise.all(spec.cart.map((line) => getProduct(line.product_id)));
  const missing = spec.cart.filter((line, i) => !products[i]);
  if (missing.length) throw new Error('Unknown product ids: ' + missing.map((m) => m.product_id).join(', '));

  const p0 = pos();
  p0.setEditingInvoiceId(null);
  p0.setSelectedClientId(spec.client_id);
  p0.setSelectedPriceListId(spec.price_list_id ?? '');
  p0.setCart(spec.cart.map((line, i) => ({
    product: products[i],
    quantity: line.qty,
    discountValue: line.discount ?? 0,
    priceListId: undefined,
  })));
  await flush();

  const priced = pos().state();
  const total = priced.totals.total;

  const p1 = pos();
  p1.setPaymentMethod(spec.method);
  p1.setCheckoutAccountId(spec.account_id);
  if (spec.method === 'cash') {
    const tendered = spec.tender === 'redondeado arriba' ? Math.ceil(total / 5) * 5 : total;
    p1.setCashTendered(String(tendered.toFixed(2)));
  } else {
    p1.setCashTendered('');
  }
  await flush();

  const before = pos().state();
  if (spec.link) {
    const want = window.__expectOnline(spec.link);
    if (before.isOnline !== want) {
      throw new Error(`link drift on ${spec.ref}: ledger says ${spec.link} (isOnline ${want}), till reports isOnline ${before.isOnline}`);
    }
  }
  if (!before.selectedClientId) throw new Error('Client did not stick');
  if (before.checkoutAccountId !== spec.account_id) throw new Error('Account did not stick: ' + before.checkoutAccountId);

  const queueIds = async () => new Promise((res) => {
    const q = db.transaction('pendingInvoices', 'readonly').objectStore('pendingInvoices').getAll();
    q.onsuccess = () => res(q.result);
  });
  const idsBefore = new Set((await queueIds()).map((r) => r.id));

  await pos().submit();
  await new Promise((r) => setTimeout(r, spec.afterSubmit ?? 900));

  const rows = await queueIds();
  const fresh = rows.find((r) => !idsBefore.has(r.id));
  const synced = rows.filter((r) => !idsBefore.has(r.id) && r.is_synced === 1);

  return {
    ref: spec.ref,
    rang: Boolean(fresh),
    priced_total: total,
    row: fresh && {
      id: fresh.id, status: fresh.sync_status, attempts: fresh.sync_attempts,
      last: fresh.last_sync_attempt_at, total: fresh.total, tax: fresh.tax_amount,
      discount: fresh.discount_amount, method: fresh.payment_method,
      account: fresh.payment_account_id, cash_session: fresh.cash_session_id,
      invoice_number: fresh.invoice_number ?? null, is_synced: fresh.is_synced,
      sync_error: fresh.sync_error, lines: fresh.items.length, created_at: fresh.created_at,
    },
    synced_count: synced.length,
    toast: document.body.innerText.match(/Elija el cliente[^\n]*|no tiene[^\n]*|[Ss]tock[^\n]*/)?.[0] ?? null,
  };
};
'__ring defined';

/**
 * Invent a client on this terminal, the way the New Client form does.
 *
 * Same id scheme and same row shape as POS.tsx's handler, so the sync remap
 * under test sees what a cashier's client would look like. The modal's own
 * validation is not exercised here; H1 is about what happens to two
 * independently invented clients at sync, not about the form.
 */
window.__mkLocalClient = async (name, opts = {}) => {
  const db = await new Promise((res) => { const r = indexedDB.open('HondukashLocalDB'); r.onsuccess = () => res(r.result); });
  const row = {
    id: 'c-local-' + crypto.randomUUID(),
    name,
    phone: opts.phone ?? null,
    email: opts.email ?? null,
    identification_number: opts.rtn ?? null,
    price_list_id: opts.price_list_id ?? null,
    updated_at: new Date().toISOString(),
  };
  await new Promise((res, rej) => { const q = db.transaction('clients', 'readwrite').objectStore('clients').put(row); q.onsuccess = () => res(); q.onerror = () => rej(q.error); });
  return row;
};
'__ring and __mkLocalClient defined';

/**
 * Put this terminal into one of §6's link states, and keep it there.
 *
 * An earlier run set `navigator.onLine` once with defineProperty and found the
 * override gone a few sales later, with the till pushing from what the ledger
 * called an offline segment. The sale was still `pending attempts 0`, so the
 * contamination was invisible in the queue and only showed up as a stray
 * sync_error. Hence: re-assert on every call, and let __ring refuse to submit
 * when the live state is not the one the row was scheduled under.
 */
window.__link = async (mode, opts = {}) => {
  const proxy = opts.proxy ?? window.__PROXY;
  const dead = 'http://127.0.0.1:9';
  const db = await new Promise((res) => { const r = indexedDB.open('HondukashLocalDB'); r.onsuccess = () => res(r.result); });
  const setApi = (v) => new Promise((res) => { const q = db.transaction('syncState', 'readwrite').objectStore('syncState').put({ key: 'apiUrl', value: v }); q.onsuccess = () => res(); });

  const forceOnLine = (value) => {
    try { delete navigator.onLine; } catch { /* own property may not exist */ }
    Object.defineProperty(navigator, 'onLine', { get: () => value, configurable: true });
  };

  const wantOnline = mode !== 'offline-L';
  forceOnLine(wantOnline);

  if (mode === 'offline-L' || mode === 'offline-S') {
    await setApi(dead);
  } else {
    await setApi(proxy);
    const name = mode === 'pass' ? 'pass' : mode;
    const r = await fetch(`${proxy}/__mode/${name}`);
    if (!r.ok) throw new Error(`proxy ${proxy} refused mode ${name}: ${r.status}`);
  }

  window.dispatchEvent(new Event(wantOnline ? 'online' : 'offline'));
  await new Promise((r) => setTimeout(r, 350));

  window.__LINK = mode;
  const st = window.__till.pos()?.state();
  return { mode, navigatorOnLine: navigator.onLine, posIsOnline: st?.isOnline, apiUrl: wantOnline ? proxy : dead, triggers: window.__till.triggers() };
};

/** The link state §6 says each mode must be rung under. */
window.__expectOnline = (mode) => mode !== 'offline-L';
'__link defined';

/**
 * Ring one row of the parsed ledger by its reference.
 *
 * Holds the two adjustments this tenant forces, both recorded per sale rather
 * than applied silently:
 *   - P6 is a shelf of 11 and the schedule asks for 80 across the day, so a
 *     line is capped to what is available on this terminal at ring time. Both
 *     tills drawing on the same 11 from separate caches is H8, not a workaround.
 *   - the tenant's discount_type is 'fixed', so a scheduled percentage is
 *     converted to that percentage of the first line's priced total, priced by
 *     the till itself rather than by arithmetic here.
 */
window.__runRef = async (ref) => {
  const row = window.__LEDGER.find((r) => r.ref === ref);
  if (!row) throw new Error('no ledger row ' + ref);
  if (row.till !== window.__TILL_ID) throw new Error(`${ref} belongs to ${row.till}, not ${window.__TILL_ID}`);
  const S = window.__SLOTS;
  if (window.__LINK !== row.link) await window.__link(row.link);

  const db = await new Promise((res) => { const r = indexedDB.open('HondukashLocalDB'); r.onsuccess = () => res(r.result); });
  const all = (s) => new Promise((res) => { const q = db.transaction(s, 'readonly').objectStore(s).getAll(); q.onsuccess = () => res(q.result); });

  let clientId;
  if (row.client.startsWith('LC-')) {
    const name = `${row.client} (${window.__TILL_ID})`;
    const existing = (await all('clients')).find((c) => c.id.startsWith('c-local-') && c.name === name);
    clientId = existing ? existing.id : (await window.__mkLocalClient(name, { rtn: '0801199900000' + row.client.slice(-1) })).id;
  } else {
    clientId = S.clients[row.client].id;
  }

  const prods = await all('products');
  const reserved = {};
  (await all('pendingInvoices')).filter((r) => r.is_synced === 0)
    .forEach((i) => i.items.forEach((it) => { reserved[it.product_id] = (reserved[it.product_id] || 0) + it.quantity; }));

  const adjustments = [];
  const cart = [];
  for (const line of row.cart) {
    const id = S.products[line.slot].id;
    const p = prods.find((x) => x.id === id);
    const avail = Math.max(0, Number(p?.quantity || 0) - (reserved[id] || 0));
    const qty = Math.min(line.qty, avail);
    if (qty !== line.qty) adjustments.push(`${line.slot} ${line.qty}->${qty} (available ${avail})`);
    if (qty > 0) cart.push({ product_id: id, qty });
  }
  if (!cart.length) {
    const skipped = { ref, rang: false, skipped: 'every line was out of stock', adjustments, scheduled: row };
    window.__RESULTS.push(skipped);
    return skipped;
  }

  let discountApplied = null;
  const d = row.discount;
  if (d && d !== '-' && d !== 'n/a') {
    const pos = window.__till.pos();
    pos.setSelectedClientId(clientId);
    pos.setSelectedPriceListId(S.price_lists[row.list].id);
    pos.setCart(cart.map((l) => ({ product: prods.find((p) => p.id === l.product_id), quantity: l.qty, discountValue: 0 })));
    await new Promise((r) => setTimeout(r, 320));
    const first = window.__till.pos().state().totals.items[0];
    const lineTotal = Number(first?.total ?? 0) + Number(first?.discount_amount ?? 0);
    const pct = d.match(/([\d.]+)\s*%/);
    const amount = pct
      ? Math.round(lineTotal * (parseFloat(pct[1]) / 100) * 100) / 100
      : parseFloat(d.replace(/[^\d.]/g, '')) || 0;
    discountApplied = { scheduled: d, appliedAsFixed: amount, onLineTotal: lineTotal };
    cart[0].discount = amount;
  }

  const res = await window.__ring({
    ref, link: row.link, client_id: clientId,
    price_list_id: S.price_lists[row.list].id,
    cart, method: row.method, account_id: S.accounts[row.account].id, tender: row.tender,
  });
  res.adjustments = adjustments;
  res.discountApplied = discountApplied;
  res.scheduled = { at: row.at, link: row.link, client: row.client, list: row.list, account: row.account, expected: row.expected };
  window.__RESULTS.push(res);
  return res;
};
'__runRef defined';
