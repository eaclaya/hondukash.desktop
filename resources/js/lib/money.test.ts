import { describe, expect, it } from 'vitest';
import { cents, percentageTax, settledLineTotal, settledSubtotal } from './money';

describe('cents', () => {
  it('rounds half away from zero on the shortest decimal, like PHP', () => {
    expect(cents(1.005)).toBe(1.01);
    expect(cents(0.615)).toBe(0.62);
    expect(cents(682.5773)).toBe(682.58);
    expect(cents(-2.345)).toBe(-2.35);
    expect(cents(10)).toBe(10);
  });

  it('settles on the decimal the arithmetic meant, not on float noise', () => {
    expect(cents(91.30 * 1.15)).toBe(105);
    expect(cents(91.30 * 0.15)).toBe(13.7);
  });
});

describe('percentage tax', () => {
  it('taxes the settled subtotal when prices exclude tax', () => {
    expect(percentageTax(2130.4346, 15, false)).toBe(319.56);
  });

  it('lets the gross line settle first when prices include tax, so seven at 350 cost 2450', () => {
    const tax = percentageTax(2130.4346, 15, true);
    expect(tax).toBe(319.57);
    expect(cents(cents(2130.4346) + tax)).toBe(2450);
  });
});

describe('document figures rebuilt for an older row', () => {
  it('settles a line total from its parts', () => {
    expect(settledLineTotal(304.3478, 1, 0, 45.6522)).toBe(350);
  });

  it('stores the subtotal after discount, not the gross figure before it', () => {
    expect(settledSubtotal(90 + 13.5, 13.5)).toBe(90);
  });
});
