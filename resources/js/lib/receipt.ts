/**
 * The 80mm receipt, built once for every path that prints one.
 *
 * The layout and the fields follow the web app's thermal template
 * (resources/views/pdf/invoice-receipt.blade.php in the backend), because a
 * customer handed a receipt from the till and one emailed from the office
 * should be looking at the same document.
 *
 * Kept as a pure function on purpose: the receipt is the last thing a customer
 * sees and the only artefact of a sale they take away, so it is worth being
 * able to assert on the exact characters without mounting the register.
 */

export const RECEIPT_WIDTH = 42;

export interface ReceiptStore {
  name?: string | null;
  address?: {
    street?: string | null;
    city?: string | null;
    state?: string | null;
    country?: string | null;
    postal_code?: string | null;
  } | null;
  phone?: string | null;
  email?: string | null;
  tax_id?: string | null;
}

/** The authorisation a fiscal number was issued under. Null when none was. */
export interface ReceiptSequence {
  identifier?: string | null;
  start_sequence?: string | null;
  end_sequence?: string | null;
  limit_date?: string | null;
}

export interface ReceiptLine {
  name: string;
  sku?: string | null;
  quantity: number;
  unit_price: number;
  discount_amount?: number;
  tax_amount?: number;
  tax_rate_value?: number | null;
}

export interface ReceiptLabels {
  store: string;
  invoice: string;
  date: string;
  cashier: string;
  client: string;
  taxId: string;
  item: string;
  qty: string;
  rate: string;
  total: string;
  discount: string;
  subtotal: string;
  totalAmount: string;
  paymentMethod: string;
  thankYou: string;
  poweredBy: string;
  cai: string;
  authorizedRange: string;
  limitDate: string;
  finalConsumer: string;
  paid: string;
  balance: string;
  notes: string;
  provisional: string;
  seller?: string;
  tendered?: string;
  change?: string;
}

export interface ReceiptDocument {
  store?: ReceiptStore | null;
  reference: string;
  issuedAt: Date;
  locale?: string;
  cashierName?: string | null;
  /** Who the sale is credited to, when that is somebody other than the cashier or the tenant tracks sellers. */
  sellerName?: string | null;
  clientName?: string | null;
  clientTaxId?: string | null;
  lines: ReceiptLine[];
  grossSubtotal: number;
  discountAmount: number;
  taxAmount: number;
  total: number;
  paidAmount?: number;
  balanceAmount?: number;
  paymentMethodLabel?: string | null;
  /** Cash handed over and the change returned, printed only for a cash tender. */
  tenderedAmount?: number | null;
  changeAmount?: number | null;
  notes?: string | null;
  sequence?: ReceiptSequence | null;
  /** Saved locally and not yet numbered by the server. */
  isProvisional?: boolean;
}

const pad = (text: string, len: number) =>
  text.length >= len ? text.substring(0, len) : text + ' '.repeat(len - text.length);

/**
 * Right-align, but never shorten. Truncating a name is cosmetic; truncating a
 * figure prints a different number from the one that was charged.
 */
const padLeft = (text: string, len: number) =>
  text.length >= len ? text : ' '.repeat(len - text.length) + text;

const center = (text: string, len: number) => {
  if (text.length >= len) return text.substring(0, len);
  const left = Math.floor((len - text.length) / 2);
  return ' '.repeat(left) + text + ' '.repeat(len - text.length - left);
};

const money = (value: number) => (Number.isFinite(value) ? value : 0).toFixed(2);

/** Wrap to the paper width rather than letting the printer clip mid-word. */
function wrap(text: string, width: number): string[] {
  const words = text.split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];

  const lines: string[] = [];
  let current = '';
  for (const word of words) {
    if (current === '') current = word;
    else if (current.length + 1 + word.length <= width) current += ` ${word}`;
    else {
      lines.push(current);
      current = word;
    }
  }
  lines.push(current);
  return lines;
}

function formatAddress(store?: ReceiptStore | null): string {
  const parts = [
    store?.address?.street,
    store?.address?.city,
    store?.address?.state,
    store?.address?.country,
  ].filter((part): part is string => Boolean(part && String(part).trim()));

  return parts.join(', ');
}

/**
 * One row per tax rate, the way the web receipt groups them.
 *
 * Falls back to a single unlabelled-by-rate row when lines carry tax without a
 * rate to group it under, so the column always reconciles to the total even if
 * the rate snapshot is missing.
 */
function taxRows(doc: ReceiptDocument): Array<{ label: string; amount: number }> {
  const byRate = new Map<number, number>();

  for (const line of doc.lines) {
    const rate = line.tax_rate_value;
    if (rate === null || rate === undefined || !Number.isFinite(rate)) continue;
    byRate.set(rate, (byRate.get(rate) ?? 0) + (line.tax_amount ?? 0));
  }

  const rows = [...byRate.entries()]
    .filter(([, amount]) => Math.abs(amount) > 0.0001)
    .sort((a, b) => a[0] - b[0])
    .map(([rate, amount]) => ({
      label: `ISV ${String(Number(rate.toFixed(2)))}%`,
      amount,
    }));

  const grouped = rows.reduce((sum, row) => sum + row.amount, 0);
  const ungrouped = doc.taxAmount - grouped;

  if (Math.abs(ungrouped) > 0.0001) {
    rows.push({ label: 'ISV', amount: ungrouped });
  }

  return rows;
}

export function buildReceiptText(doc: ReceiptDocument, labels: ReceiptLabels): string {
  const W = RECEIPT_WIDTH;
  const heavy = '='.repeat(W);
  const light = '-'.repeat(W);
  const totalLine = (label: string, value: string) => `${pad(`${label}:`, 30)}${padLeft(value, 12)}\n`;

  let r = '';
  r += `${heavy}\n`;

  // ── Company ────────────────────────────────────────────────
  r += `${center((doc.store?.name || labels.store).toUpperCase(), W)}\n`;
  for (const line of wrap(formatAddress(doc.store), W)) {
    r += `${center(line, W)}\n`;
  }
  const contact = [doc.store?.phone, doc.store?.email].filter(Boolean).join(' · ');
  if (contact) r += `${center(contact, W)}\n`;
  if (doc.store?.tax_id) r += `${center(`RTN: ${doc.store.tax_id}`, W)}\n`;

  r += `${light}\n`;

  // ── Document ───────────────────────────────────────────────
  r += `${labels.invoice}: ${doc.reference}\n`;
  r += `${labels.date}: ${doc.issuedAt.toLocaleString(doc.locale || 'es-HN')}\n`;
  if (doc.cashierName) r += `${labels.cashier}: ${doc.cashierName}\n`;
  if (doc.sellerName) r += `${labels.seller ?? 'Seller'}: ${doc.sellerName}\n`;

  // The fiscal block appears exactly when a sequence issued the number. The
  // terminal never decides that for itself — it prints what the server sent.
  const seq = doc.sequence;
  if (seq && (seq.identifier || seq.start_sequence || seq.end_sequence)) {
    if (seq.identifier) r += `${labels.cai}: ${seq.identifier}\n`;
    if (seq.start_sequence || seq.end_sequence) {
      r += `${labels.authorizedRange}:\n`;
      r += `  ${seq.start_sequence || '—'} - ${seq.end_sequence || '—'}\n`;
    }
    if (seq.limit_date) r += `${labels.limitDate}: ${seq.limit_date}\n`;
  }

  r += `${light}\n`;

  // ── Client ─────────────────────────────────────────────────
  r += `${labels.client}: ${doc.clientName || labels.finalConsumer}\n`;
  if (doc.clientTaxId) r += `${labels.taxId}: ${doc.clientTaxId}\n`;

  r += `${light}\n`;
  r += `${pad(labels.item, 23)}${padLeft(labels.qty, 4)} ${padLeft(labels.rate, 6)} ${padLeft(labels.total, 7)}\n`;
  r += `${light}\n`;

  // ── Lines ──────────────────────────────────────────────────
  for (const line of doc.lines) {
    const gross = line.quantity * line.unit_price;
    r += `${pad(line.name, W)}\n`;
    if (line.sku) r += `  ${pad(line.sku, W - 2)}\n`;
    const qtyAndPrice = `  ${line.quantity} x ${money(line.unit_price)}`;
    const lineTotal = money(gross);
    r += `${pad(qtyAndPrice, Math.max(W - lineTotal.length, 0))}${lineTotal}\n`;
    if ((line.discount_amount ?? 0) > 0) {
      r += `${padLeft(`${labels.discount}: -${money(line.discount_amount ?? 0)}`, W)}\n`;
    }
  }

  // ── Totals ─────────────────────────────────────────────────
  r += `${light}\n`;
  r += totalLine(labels.subtotal, money(doc.grossSubtotal));
  if (doc.discountAmount > 0) r += totalLine(labels.discount, `-${money(doc.discountAmount)}`);
  for (const row of taxRows(doc)) r += totalLine(row.label, money(row.amount));
  r += `${light}\n`;
  r += totalLine(labels.totalAmount, money(doc.total));

  const paid = doc.paidAmount ?? 0;
  const balance = doc.balanceAmount ?? 0;
  if (paid > 0.0001 || balance > 0.0001) {
    r += totalLine(labels.paid, money(paid));
    r += totalLine(labels.balance, money(balance));
  }

  if (doc.tenderedAmount !== null && doc.tenderedAmount !== undefined && doc.tenderedAmount > 0) {
    r += totalLine(labels.tendered ?? 'Tendered', money(doc.tenderedAmount));
    r += totalLine(labels.change ?? 'Change', money(doc.changeAmount ?? 0));
  }

  r += `${heavy}\n`;

  // ── Footer ─────────────────────────────────────────────────
  if (doc.notes) {
    r += `${labels.notes}\n`;
    for (const line of wrap(doc.notes, W)) r += `${line}\n`;
    r += `${light}\n`;
  }

  if (doc.paymentMethodLabel) {
    r += `${center(`${labels.paymentMethod}: ${doc.paymentMethodLabel}`, W)}\n`;
  }

  // A sale rung without a server number is not a fiscal document yet, and must
  // not be mistaken for one.
  if (doc.isProvisional) {
    r += `${center(labels.provisional, W)}\n`;
  }

  r += `${center(labels.thankYou, W)}\n`;
  r += `${center(labels.poweredBy, W)}\n`;
  r += `${heavy}\n\n\n`;

  return r;
}

export interface RegisterCloseLabels {
  title: string;
  store: string;
  register: string;
  session: string;
  cashier: string;
  openedAt: string;
  closedAt: string;
  openingAmount: string;
  countedAmount: string;
  expectedAmount: string;
  variance: string;
  status: string;
  signature: string;
}

export interface RegisterCloseReport {
  storeName?: string | null;
  registerName?: string | null;
  sessionNumber?: string | null;
  cashierName?: string | null;
  openedAt?: string | null;
  closedAt?: string | null;
  openingAmount: number;
  countedAmount: number | null;
  expectedAmount: number | null;
  variance: number | null;
  statusLabel: string;
  locale?: string;
}

/**
 * The paper a cashier signs when their register is counted: what was opened with, what
 * was counted, what the server expected and the difference. Every figure is the server's.
 */
export function buildRegisterCloseText(report: RegisterCloseReport, labels: RegisterCloseLabels): string {
  const W = RECEIPT_WIDTH;
  const heavy = '='.repeat(W);
  const light = '-'.repeat(W);
  const row = (label: string, value: string) => `${pad(`${label}:`, 30)}${padLeft(value, 12)}\n`;
  const when = (value?: string | null) => (value ? new Date(value).toLocaleString(report.locale || 'es-HN') : '—');
  const figure = (value: number | null) => (value === null ? '—' : money(value));

  let r = `${heavy}\n`;
  r += `${center(labels.title.toUpperCase(), W)}\n`;
  r += `${center((report.storeName || labels.store).toUpperCase(), W)}\n`;
  r += `${light}\n`;
  r += `${labels.register}: ${report.registerName || '—'}\n`;
  r += `${labels.session}: ${report.sessionNumber || '—'}\n`;
  r += `${labels.cashier}: ${report.cashierName || '—'}\n`;
  r += `${labels.openedAt}: ${when(report.openedAt)}\n`;
  r += `${labels.closedAt}: ${when(report.closedAt)}\n`;
  r += `${light}\n`;
  r += row(labels.openingAmount, money(report.openingAmount));
  r += row(labels.countedAmount, figure(report.countedAmount));
  r += row(labels.expectedAmount, figure(report.expectedAmount));
  r += row(labels.variance, figure(report.variance));
  r += `${light}\n`;
  r += `${labels.status}: ${report.statusLabel}\n\n\n`;
  r += `${center('_'.repeat(28), W)}\n`;
  r += `${center(labels.signature, W)}\n`;
  r += `${heavy}\n\n\n`;

  return r;
}
