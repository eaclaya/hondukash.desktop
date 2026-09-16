/**
 * Who a sale is credited to, as the server's seller settings allow.
 *
 * The seller is separate from whoever rings the sale up: the cashier is the token
 * user, the seller is a User or an Employee chosen here and validated on push.
 */

export interface SellerOption {
  id: string;
  name: string;
  type: 'user' | 'employee';
}

export interface SellerSettings {
  enabled: boolean;
  type: 'user' | 'employee';
  sellers: SellerOption[];
  currentUserIsSeller: boolean;
  canChangeSeller: boolean;
  defaultForCurrentUser: SellerOption | null;
}

const readOption = (value: any, fallbackType: 'user' | 'employee'): SellerOption | null => {
  if (typeof value?.id !== 'string' || value.id === '') return null;
  const type = value.type === 'employee' || value.type === 'user' ? value.type : fallbackType;
  return { id: value.id, name: typeof value.name === 'string' ? value.name : value.id, type };
};

export function readSellerSettings(config: any): SellerSettings {
  const salesman = config?.salesman ?? {};
  const type: 'user' | 'employee' = salesman.type === 'employee' ? 'employee' : 'user';
  const sellers = Array.isArray(salesman.salesmen)
    ? salesman.salesmen.map((value: any) => readOption(value, type)).filter((option: SellerOption | null): option is SellerOption => option !== null)
    : [];

  return {
    enabled: salesman.enabled === true,
    type,
    sellers,
    currentUserIsSeller: salesman.current_user_is_salesman === true,
    canChangeSeller: salesman.can_change_salesman === true,
    defaultForCurrentUser: readOption(salesman.default_for_current_user, type),
  };
}

/**
 * The seller a new sale starts with.
 *
 * A user who holds a seller role and may not change it sells as themselves. Otherwise the
 * client's assigned seller, when it is still offered, then the user's own default.
 */
export function defaultSeller(settings: SellerSettings, client: { salesman_id?: string | null; salesman_type?: string | null } | null | undefined): SellerOption | null {
  if (!settings.enabled) return null;

  if (settings.currentUserIsSeller && !settings.canChangeSeller) {
    return settings.defaultForCurrentUser;
  }

  const assigned = client?.salesman_id
    ? settings.sellers.find(option => option.id === client.salesman_id && (!client.salesman_type || option.type === client.salesman_type))
    : undefined;

  return assigned ?? settings.defaultForCurrentUser;
}

export const canPickSeller = (settings: SellerSettings): boolean =>
  settings.enabled && settings.canChangeSeller && settings.sellers.length > 0;
