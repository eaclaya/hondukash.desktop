import { describe, expect, it } from 'vitest';
import {
  cents, grossFromNet, netFromGross, netFromRate, percentageTax, precise, settledLineTotal, settledSubtotal,
} from './money';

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

  /**
   * The discount off a 240.00 shelf line is 36.00 gross and 31.3043 net. Rounding it to 31.30
   * before subtracting leaves 177.40 of net where 177.39 was charged, and the line total lands
   * a cent above what the customer paid.
   */
  it('subtracts a discount at the precision it was given, not at cents', () => {
    const discount = precise(36 / 1.15);
    expect(discount).toBe(31.3043);
    expect(settledLineTotal(17.3913, 12, discount, 26.61)).toBe(204);
    expect(cents(17.3913 * 12 - discount)).toBe(177.39);
  });

  it('stores the subtotal after discount, not the gross figure before it', () => {
    expect(settledSubtotal(90 + 13.5, 13.5)).toBe(90);
  });
});

describe('the net behind a gross price somebody typed', () => {
  /**
   * The contract's own worked example (C §1.1): L580.00 at 15% is stored as 504.3479, not
   * 504.3478. Every value here was taken from PHP's `Money::netFromGross` on the backend.
   */
  it('rounds up, so the net times the rate lands on or above the gross that was quoted', () => {
    expect(netFromGross(580, 15)).toBe(504.3479);
    expect(netFromGross(100, 15)).toBe(86.9566);
    expect(netFromGross(99.99, 12)).toBe(89.2768);
    expect(netFromGross(33.33, 5.2)).toBe(31.6826);
    expect(netFromGross(0.01, 15)).toBe(0.0087);
  });

  it('leaves a gross that divides exactly where it lands, rather than a hundredth of a cent above', () => {
    expect(netFromGross(115, 15)).toBe(100);
    expect(netFromGross(57.5, 15)).toBe(50);
  });

  it('keeps the sign of a credit and is zero for nothing typed', () => {
    expect(netFromGross(-115, 15)).toBe(-100);
    expect(netFromGross(0, 15)).toBe(0);
  });

  it('reads a fixed-amount rate as an amount per unit and a missing rate as no tax at all', () => {
    expect(netFromRate(115, 'percentage', 15)).toBe(100);
    expect(netFromRate(115, 'fixed_amount', 15)).toBe(100);
    expect(netFromRate(10, 'fixed_amount', 15)).toBe(0);
    expect(netFromRate(123.456789, null, null)).toBe(123.4568);
    expect(netFromRate(123.456789, 'percentage', 0)).toBe(123.4568);
  });

  it('grosses a stored net back up for the operator to read, each rate in its own way', () => {
    expect(grossFromNet(100, 'percentage', 15)).toBe(115);
    expect(grossFromNet(100, 'fixed_amount', 15)).toBe(115);
    expect(grossFromNet(100, null, null)).toBe(100);
    expect(grossFromNet(100, 'percentage', 0)).toBe(100);
  });
});
