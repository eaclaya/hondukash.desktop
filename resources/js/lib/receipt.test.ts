import { describe, it, expect } from 'vitest';
import { buildReceiptText, buildRegisterCloseText, RECEIPT_WIDTH, type ReceiptDocument, type ReceiptLabels } from './receipt';

/**
 * The receipt is the only artefact of a sale the customer takes away, and the
 * one thing they can check the till against. Every case here is something that
 * has to hold on the paper itself, not in the state behind it.
 *
 * The web app prints the same document from
 * resources/views/pdf/invoice-receipt.blade.php in the backend repo; where the
 * two are meant to agree, that template is the reference.
 */

const LABELS: ReceiptLabels = {
  store: 'Tienda',
  invoice: 'Factura',
  date: 'Fecha',
  cashier: 'Cajero',
  client: 'Cliente',
  taxId: 'RTN',
  item: 'ARTÍCULO',
  qty: 'CANT',
  rate: 'PRECIO',
  total: 'TOTAL',
  discount: 'DESCUENTO',
  subtotal: 'SUBTOTAL',
  totalAmount: 'IMPORTE TOTAL',
  paymentMethod: 'Método de pago',
  thankYou: '¡GRACIAS POR SU COMPRA!',
  poweredBy: 'Desarrollado por Hondukash',
  cai: 'CAI',
  authorizedRange: 'RANGO AUTORIZADO',
  limitDate: 'Fecha límite',
  finalConsumer: 'Consumidor Final',
  paid: 'ABONADO',
  balance: 'SALDO',
  notes: 'NOTAS',
  provisional: '*** DOCUMENTO PROVISIONAL ***',
  seller: 'Vendedor',
  tendered: 'EFECTIVO RECIBIDO',
  change: 'CAMBIO',
};

function doc(overrides: Partial<ReceiptDocument> = {}): ReceiptDocument {
  return {
    store: { name: 'Ruth Webb', tax_id: '08019995123456' },
    reference: '0001-0001-00000039',
    issuedAt: new Date('2026-08-30T18:00:00Z'),
    locale: 'es-HN',
    clientName: 'Karli Strosin',
    lines: [{
      name: 'AB 80 Abro',
      sku: 'P0043',
      quantity: 1,
      unit_price: 100,
      discount_amount: 0,
      tax_amount: 18,
      tax_rate_value: 18,
    }],
    grossSubtotal: 100,
    discountAmount: 0,
    taxAmount: 18,
    total: 118,
    ...overrides,
  };
}

const build = (overrides: Partial<ReceiptDocument> = {}) => buildReceiptText(doc(overrides), LABELS);

/** The figure printed against a totals label, as a number. */
function totalFor(receipt: string, label: string): number {
  // Totals rows start at column 0; a line-level discount is right-aligned and
  // shares the label, so anchoring at the start keeps them apart.
  const line = receipt.split('\n').find(l => l.startsWith(`${label}:`));
  if (!line) throw new Error(`no "${label}" row in:\n${receipt}`);
  return Number(line.slice(30).trim());
}

describe('the paper reconciles', () => {
  /**
   * The defect this builder was extracted to fix: lines were rendered from the
   * product's base price while the totals came from the pricing calculator, so
   * a discounted sale printed 100.00 above a subtotal of 75.00.
   */
  it('sums its line rows to the subtotal it prints', () => {
    const receipt = build({
      lines: [
        { name: 'A', quantity: 2, unit_price: 30, tax_amount: 0, tax_rate_value: null },
        { name: 'B', quantity: 1, unit_price: 40, tax_amount: 0, tax_rate_value: null },
      ],
      grossSubtotal: 100, discountAmount: 0, taxAmount: 0, total: 100,
    });

    expect(receipt).toContain('60.00');
    expect(receipt).toContain('40.00');
    expect(totalFor(receipt, 'SUBTOTAL')).toBe(100);
  });

  it('reads subtotal minus discount plus tax as the total', () => {
    const receipt = build({
      lines: [{ name: 'A', quantity: 1, unit_price: 100, discount_amount: 25, tax_amount: 13.5, tax_rate_value: 18 }],
      grossSubtotal: 100, discountAmount: 25, taxAmount: 13.5, total: 88.5,
    });

    const subtotal = totalFor(receipt, 'SUBTOTAL');
    const discount = totalFor(receipt, 'DESCUENTO');
    const total = totalFor(receipt, 'IMPORTE TOTAL');

    expect(subtotal + discount + 13.5).toBeCloseTo(total, 2);
  });

  it('shows the discount on the line that carried it', () => {
    const receipt = build({
      lines: [{ name: 'A', quantity: 1, unit_price: 100, discount_amount: 25, tax_amount: 0, tax_rate_value: null }],
      grossSubtotal: 100, discountAmount: 25, taxAmount: 0, total: 75,
    });

    expect(receipt).toContain('DESCUENTO: -25.00');
  });

  it('omits the discount row when nothing was discounted', () => {
    expect(build()).not.toContain('DESCUENTO');
  });
});

describe('tax rows', () => {
  it('prints one row per rate rather than a single lump', () => {
    const receipt = build({
      lines: [
        { name: 'A', quantity: 1, unit_price: 100, tax_amount: 15, tax_rate_value: 15 },
        { name: 'B', quantity: 1, unit_price: 100, tax_amount: 18, tax_rate_value: 18 },
      ],
      grossSubtotal: 200, discountAmount: 0, taxAmount: 33, total: 233,
    });

    expect(totalFor(receipt, 'ISV 15%')).toBe(15);
    expect(totalFor(receipt, 'ISV 18%')).toBe(18);
  });

  it('adds up lines that share a rate', () => {
    const receipt = build({
      lines: [
        { name: 'A', quantity: 1, unit_price: 100, tax_amount: 15, tax_rate_value: 15 },
        { name: 'B', quantity: 1, unit_price: 100, tax_amount: 15, tax_rate_value: 15 },
      ],
      grossSubtotal: 200, discountAmount: 0, taxAmount: 30, total: 230,
    });

    expect(totalFor(receipt, 'ISV 15%')).toBe(30);
  });

  it('keeps a fractional rate in its label', () => {
    const receipt = build({
      lines: [{ name: 'A', quantity: 1, unit_price: 100, tax_amount: 5.2, tax_rate_value: 5.2 }],
      grossSubtotal: 100, discountAmount: 0, taxAmount: 5.2, total: 105.2,
    });

    expect(receipt).toContain('ISV 5.2%');
  });

  it('leaves an untaxed sale with no tax row', () => {
    const receipt = build({
      lines: [{ name: 'A', quantity: 1, unit_price: 100, tax_amount: 0, tax_rate_value: null }],
      grossSubtotal: 100, discountAmount: 0, taxAmount: 0, total: 100,
    });

    expect(receipt).not.toContain('ISV');
  });

  /** Otherwise the column silently stops adding up to the total. */
  it('still accounts for tax the lines could not attribute to a rate', () => {
    const receipt = build({
      lines: [{ name: 'A', quantity: 1, unit_price: 100, tax_amount: 15, tax_rate_value: null }],
      grossSubtotal: 100, discountAmount: 0, taxAmount: 15, total: 115,
    });

    expect(totalFor(receipt, 'ISV')).toBe(15);
  });
});

describe('the fiscal block', () => {
  const sequence = {
    identifier: 'CA0001-0001-00002-0001',
    start_sequence: '0001-0001-00000001',
    end_sequence: '0001-0001-00001000',
    limit_date: '2027-06-16',
  };

  it('prints the authorisation when a sequence issued the number', () => {
    const receipt = build({ sequence });

    expect(receipt).toContain('CAI: CA0001-0001-00002-0001');
    expect(receipt).toContain('RANGO AUTORIZADO');
    expect(receipt).toContain('0001-0001-00000001 - 0001-0001-00001000');
    expect(receipt).toContain('Fecha límite: 2027-06-16');
  });

  /**
   * Absence is the server's answer, not a gap to fill in. A sale numbered
   * outside any authorisation is a valid non-fiscal document and must not
   * carry a block implying otherwise.
   */
  it('prints no block when no sequence issued the number', () => {
    const receipt = build({ sequence: null });

    expect(receipt).not.toContain('CAI');
    expect(receipt).not.toContain('RANGO AUTORIZADO');
  });

  it('prints no block for an empty sequence object', () => {
    expect(build({ sequence: {} })).not.toContain('CAI:');
  });

  it('omits the limit date when the authorisation has none', () => {
    const receipt = build({ sequence: { ...sequence, limit_date: null } });

    expect(receipt).toContain('CAI:');
    expect(receipt).not.toContain('Fecha límite');
  });
});

describe('a sale with no number yet', () => {
  it('is marked so it cannot pass for a fiscal document', () => {
    expect(build({ isProvisional: true })).toContain('*** DOCUMENTO PROVISIONAL ***');
  });

  it('is not marked once the server has numbered it', () => {
    expect(build({ isProvisional: false })).not.toContain('PROVISIONAL');
  });
});

describe('the header', () => {
  it('names the store that issued it rather than the software', () => {
    const receipt = build({ store: { name: 'Ruth Webb' } });

    expect(receipt).toContain('RUTH WEBB');
    expect(receipt).not.toContain('HONDUKASH\n');
  });

  it('carries the address, contact and RTN', () => {
    const receipt = build({
      store: {
        name: 'Ruth Webb',
        address: { street: 'Colonia Kennedy', city: 'Tegucigalpa', state: 'Francisco Morazan' },
        phone: '88832332',
        email: 'contacto@hola.com',
        tax_id: '08019995123456',
      },
    });

    expect(receipt).toContain('Colonia Kennedy');
    expect(receipt).toContain('88832332 · contacto@hola.com');
    expect(receipt).toContain('RTN: 08019995123456');
  });

  it('falls back to Consumidor Final when the sale names no client', () => {
    expect(build({ clientName: null })).toContain('Cliente: Consumidor Final');
  });

  it('prints the client RTN only when there is one', () => {
    expect(build({ clientTaxId: 'TAX-944' })).toContain('RTN: TAX-944');
    expect(build({ clientTaxId: null })).not.toContain('RTN: TAX-944');
  });
});

describe('payments', () => {
  it('shows what was paid and what is left when a balance stands', () => {
    const receipt = build({ paidAmount: 50, balanceAmount: 68 });

    expect(totalFor(receipt, 'ABONADO')).toBe(50);
    expect(totalFor(receipt, 'SALDO')).toBe(68);
  });

  it('omits both on a sale settled in full at the till', () => {
    const receipt = build({ paidAmount: 0, balanceAmount: 0 });

    expect(receipt).not.toContain('ABONADO');
    expect(receipt).not.toContain('SALDO');
  });
});

describe('paper width', () => {
  it('never emits a line wider than the roll', () => {
    const receipt = build({
      store: {
        name: 'A Very Long Trading Name That Would Overrun The Paper',
        address: { street: 'An extremely long street name that keeps going', city: 'Tegucigalpa' },
      },
      lines: [{
        name: 'ABRAZADERA DE ACERO INOXIDABLE 1-1/4 X 12.7MM BTH EXTRA LONG',
        sku: 'A-VERY-LONG-SKU-0001',
        quantity: 12,
        unit_price: 1234.56,
        discount_amount: 99.99,
        tax_amount: 100,
        tax_rate_value: 15,
      }],
      notes: 'A long note that should wrap across the paper rather than run off the end of it',
      grossSubtotal: 14814.72, discountAmount: 99.99, taxAmount: 100, total: 14814.73,
    });

    const tooWide = receipt.split('\n').filter(line => line.length > RECEIPT_WIDTH);
    expect(tooWide).toEqual([]);
  });

  it('wraps notes instead of truncating them', () => {
    const receipt = build({ notes: 'Entregado en mostrador por el cajero de turno segun acuerdo previo' });

    expect(receipt).toContain('NOTAS');
    expect(receipt).toContain('Entregado');
    expect(receipt).toContain('previo');
  });
});

describe('who sold it and the change handed back', () => {
  it('names the seller apart from the cashier', () => {
    const text = buildReceiptText(doc({ cashierName: 'Ana', sellerName: 'EMP-2 — Luis' }), LABELS);
    expect(text).toContain('Cajero: Ana');
    expect(text).toContain('Vendedor: EMP-2 — Luis');
  });

  it('prints cash tendered and change only when cash was tendered', () => {
    const withCash = buildReceiptText(doc({ tenderedAmount: 200, changeAmount: 82 }), LABELS);
    expect(withCash).toMatch(/EFECTIVO RECIBIDO:\s+200\.00/);
    expect(withCash).toMatch(/CAMBIO:\s+82\.00/);
    expect(buildReceiptText(doc(), LABELS)).not.toContain('CAMBIO');
  });
});

describe('register close report', () => {
  const labels = {
    title: 'Cierre de caja', store: 'Tienda', register: 'Caja', session: 'Sesión', cashier: 'Cajero',
    openedAt: 'Apertura', closedAt: 'Cierre', openingAmount: 'Fondo inicial', countedAmount: 'Contado',
    expectedAmount: 'Esperado', variance: 'Diferencia', status: 'Estado', signature: 'Firma del cajero',
  };

  it('prints the servers figures and fits the paper', () => {
    const text = buildRegisterCloseText({
      storeName: 'Centro', registerName: 'Caja 1', sessionNumber: 'S-7', cashierName: 'Ana',
      openedAt: '2026-09-16T08:00:00Z', closedAt: '2026-09-16T17:00:00Z',
      openingAmount: 500, countedAmount: 1480, expectedAmount: 1500, variance: -20, statusLabel: 'Pendiente de conciliación',
    }, labels);

    expect(text).toMatch(/Contado:\s+1480\.00/);
    expect(text).toMatch(/Esperado:\s+1500\.00/);
    expect(text).toMatch(/Diferencia:\s+-20\.00/);
    for (const line of text.split('\n')) expect(line.length).toBeLessThanOrEqual(RECEIPT_WIDTH);
  });
});
