import { describe, expect, it } from 'vitest';
import { canPickSeller, defaultSeller, readSellerSettings } from './seller';

const config = (overrides: Record<string, unknown> = {}) => ({
  salesman: {
    enabled: true,
    type: 'employee',
    salesmen: [
      { id: 'emp-ana', name: 'EMP-1 — Ana', type: 'employee' },
      { id: 'emp-luis', name: 'EMP-2 — Luis', type: 'employee' },
    ],
    current_user_is_salesman: false,
    can_change_salesman: true,
    default_for_current_user: { id: 'emp-ana', name: 'EMP-1 — Ana', type: 'employee' },
    ...overrides,
  },
});

describe('seller settings', () => {
  it('reads nothing when the tenant does not track sellers', () => {
    const settings = readSellerSettings({});
    expect(settings.enabled).toBe(false);
    expect(defaultSeller(settings, { salesman_id: 'emp-luis' })).toBeNull();
    expect(canPickSeller(settings)).toBe(false);
  });

  it('starts from the clients assigned seller when it is still offered', () => {
    const settings = readSellerSettings(config());
    expect(defaultSeller(settings, { salesman_id: 'emp-luis', salesman_type: 'employee' })?.id).toBe('emp-luis');
  });

  it('falls back to the users own default when the client has none or an unknown one', () => {
    const settings = readSellerSettings(config());
    expect(defaultSeller(settings, null)?.id).toBe('emp-ana');
    expect(defaultSeller(settings, { salesman_id: 'gone' })?.id).toBe('emp-ana');
    expect(defaultSeller(settings, { salesman_id: 'emp-luis', salesman_type: 'user' })?.id).toBe('emp-ana');
  });

  it('keeps a seller who may not change it on their own sales', () => {
    const settings = readSellerSettings(config({
      type: 'user',
      salesmen: [{ id: 'u-ana', name: 'Ana', type: 'user' }, { id: 'u-luis', name: 'Luis', type: 'user' }],
      current_user_is_salesman: true,
      can_change_salesman: false,
      default_for_current_user: { id: 'u-ana', name: 'Ana', type: 'user' },
    }));
    expect(defaultSeller(settings, { salesman_id: 'u-luis' })?.id).toBe('u-ana');
    expect(canPickSeller(settings)).toBe(false);
  });

  it('leaves the seller empty, crediting the issuer, when the user has no seller record', () => {
    const settings = readSellerSettings(config({ default_for_current_user: null }));
    expect(defaultSeller(settings, null)).toBeNull();
  });
});
