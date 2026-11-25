/** Load the driver, the parsed ledger and the rev-3 slot map into a terminal. */
window.__setup = async (tillId, proxy) => {
  const base = '/@fs/Users/eaclaya/Sites/hondukash.desktop/qa/2026-10-15-day-run/';
  window.__PROXY = proxy;
  window.__TILL_ID = tillId;
  window.__LEDGER = await (await fetch(base + 'ledger.json')).json();
  window.__SLOTS = await (await fetch(base + 'slots-rev3.json')).json();
  window.__RESULTS = window.__RESULTS || [];
  return { till: tillId, proxy, ledgerRows: window.__LEDGER.length, mine: window.__LEDGER.filter((r) => r.till === tillId).length, results: window.__RESULTS.length };
};
'setup defined';
