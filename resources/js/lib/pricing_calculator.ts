import { cents, percentageTax, precise } from './money';
import { netFromTypedPrice, typedPriceShown, type LineTaxRate } from './typed_price';

// TypeScript Reference Implementation of the Offline Pricing Calculator
// This code aligns 1-to-1 with the Laravel backend calculation logic.

export interface CachedProduct {
  id: string;
  sku: string;
  name: string;
  base_price: number;
  base_cost: number;
  tax_rate_id: string | null;
  category: { id: string; name: string } | null;
  tags?: string[] | string | null;
  attributes: {
    tags?: string | string[];
    [key: string]: any;
  } | null;
  stores?: Array<{ id: string; price: number | null; cost?: number | null }>;
}

export interface CachedClient {
  id: string;
  name: string;
  type: string | null;
  tags: string[];
  price_list_id: string | null;
}

export interface PriceListOverride {
  product_id: string;
  store_id: string | null;
  price: number;
}

export interface CachedPriceList {
  id: string;
  name: string;
  is_active: boolean;
  is_default: boolean;
  overrides: PriceListOverride[];
}

export type ConditionOperator =
  | 'equals' | '='
  | 'not_equals' | '!='
  | 'greater_than' | '>'
  | 'greater_than_or_equal' | '>='
  | 'less_than' | '<'
  | 'less_than_or_equal' | '<='
  | 'contains' | 'not_contains'
  | 'in' | 'not_in';

export interface PricingCondition {
  field: string;
  operator: ConditionOperator;
  value: any;
}

export interface PricingConditionGroup {
  all?: (PricingCondition | PricingConditionGroup)[];
  any?: (PricingCondition | PricingConditionGroup)[];
}

export interface CachedPricingRule {
  id: string;
  name: string;
  rule_type: 'discount_percent' | 'discount_fixed' | 'special_price';
  value: number;
  conditions: PricingConditionGroup | null;
  priority: number;
  is_stackable: boolean;
  valid_from: string | null;
  valid_to: string | null;
  is_active: boolean;
}

export interface TaxExemptionRule {
  type: 'customer_type' | 'product_category' | 'amount_threshold' | 'location';
  value: string;
}

export interface CachedTaxRate {
  id: string;
  name: string;
  calculation_type: 'percentage' | 'fixed_amount';
  tax_rate: number;
  compound: boolean;
  is_default: boolean;
  rules: {
    exemptions?: TaxExemptionRule[];
  } | null;
}

export interface LocalAccountingSettings {
  tax_inclusive_pricing: boolean;
  discount_enabled: boolean;
  discount_applies_to: 'base_price' | 'listing_price';
  current_store_id: string | null;
  can_deep_discount: boolean;
  can_sell_below_cost: boolean;
  /**
   * The instant a rule's window is judged against. Absent means now, which is
   * every sale this terminal rings.
   *
   * It exists for the parity fixture, which carries the instant the server
   * priced each scenario at: a rule's window is a date, so expectations frozen
   * on one day describe a different cart on the next, and a replay reading its
   * own clock went red the morning after it was generated.
   */
  evaluated_at?: string | null;
}

function dataGet(obj: any, path: string): any {
  if (!obj) return undefined;
  return path.split('.').reduce((acc, part) => {
    if (acc === null || acc === undefined) return undefined;
    return acc[part];
  }, obj);
}

/**
 * A line that opted out of every price list ("Detalle" in the UI).
 *
 * The backend spells this the same way — a line carrying it is priced from the
 * product rather than from the invoice or client list, so the two must agree on
 * the literal. See TenantInvoiceService::preview().
 */
export const ITEM_PRICE_LIST_NONE = '__none__';

export class OfflinePricingCalculator {
  private static overrideIndex = new WeakMap<CachedPriceList, Map<string, PriceListOverride[]>>();

  private products: Map<string, CachedProduct>;
  private clients: Map<string, CachedClient>;
  private priceLists: Map<string, CachedPriceList>;
  private pricingRules: CachedPricingRule[];
  private taxRates: Map<string, CachedTaxRate>;
  private settings: LocalAccountingSettings;

  constructor(
    products: Map<string, CachedProduct>,
    clients: Map<string, CachedClient>,
    priceLists: Map<string, CachedPriceList>,
    pricingRules: CachedPricingRule[],
    taxRates: Map<string, CachedTaxRate>,
    settings: LocalAccountingSettings
  ) {
    this.products = products;
    this.clients = clients;
    this.priceLists = priceLists;
    this.pricingRules = pricingRules;
    this.taxRates = taxRates;
    this.settings = settings;
  }

  /**
   * Price a cart exactly as `TenantInvoiceService::preview()` would.
   *
   * A line carrying `price_overridden` is pinned here and nowhere else, which is the point: it
   * keeps the price it was given, no pricing rule is offered it, and no price list — the line's,
   * the document's, the client's or the default — replaces it. Guarding each of those callers
   * instead would leave the next one to be written unguarded, and the push stores whatever price
   * it is handed. The typed figure arrives as `unit_price_with_tax`, in the convention the screen
   * shows it in; see `netFromTypedPrice`.
   */
  public preview(payload: any): any {
    const rawItems = Array.isArray(payload.items) ? payload.items : [];
    const items = this.normalisePreviewItems(rawItems);
    const client = payload.client_id ? this.clients.get(payload.client_id) || null : null;
    const invoiceTags = this.normaliseTags(payload.tags || []);
    
    const activeRules = this.pricingRules
      .filter(rule => this.isRuleValid(rule))
      .sort((a, b) => {
        if (b.priority !== a.priority) return b.priority - a.priority;
        if (a.id === b.id) return 0;
        return a.id < b.id ? -1 : 1;
      });

    const skuQuantityTotals = this.calculateSkuQuantityTotals(items);
    
    const invoicePriceListId = payload.price_list_id || null;
    const invoicePriceList = invoicePriceListId ? this.priceLists.get(invoicePriceListId) || null : null;
    const skipClientPriceList = ('price_list_id' in payload) && invoicePriceList === null;
    
    const clientContext = this.buildClientContext(client);
    const baseTotals = this.calculateBasePreviewTotals(items);
    const invoiceContext = {
      client: clientContext,
      invoice: {
        subtotal: baseTotals.subtotal,
        total: baseTotals.subtotal + baseTotals.tax,
        tags: invoiceTags,
        tag: invoiceTags[0] || null,
      },
      store_id: this.settings.current_store_id,
    };

    const results = [];
    let grossSubtotal = 0;
    let netSubtotal = 0;
    let netTax = 0;
    let netDiscount = 0;
    const rulesSummary: Record<string, any> = {};

    for (const item of items) {
      const product = item.product_id ? this.products.get(item.product_id) || null : null;
      const itemPriceListId = item.price_list_id || null;
      const itemPriceList = itemPriceListId && itemPriceListId !== ITEM_PRICE_LIST_NONE
        ? this.priceLists.get(itemPriceListId) || null
        : null;

      let preResolved: { unit_price: number; price_list_price: number | null; has_list_price: boolean };

      const priceTyped = item.price_overridden === true;
      const typedPrice = priceTyped && item.unit_price_with_tax !== null ? item.unit_price_with_tax : null;

      if (typedPrice !== null) {
        item.unit_price = netFromTypedPrice(
          typedPrice,
          this.resolveItemTaxRate(item, product),
          this.settings.tax_inclusive_pricing,
        );
      }

      if (priceTyped) {
        preResolved = { unit_price: Math.max(item.unit_price, 0), price_list_price: null, has_list_price: false };
      } else if (itemPriceListId === ITEM_PRICE_LIST_NONE && product) {
        preResolved = {
          unit_price: this.storeOrBasePrice(product),
          price_list_price: null,
          has_list_price: false,
        };
      } else {
        preResolved = this.resolveProductPrice(product, client, invoicePriceList, skipClientPriceList);

        if (itemPriceList && product) {
          const itemPlPrice = this.resolvePriceListPrice(product, itemPriceList);
          if (itemPlPrice !== null) {
            const basePrice = product.base_price;
            preResolved = {
              unit_price: itemPlPrice,
              price_list_price: itemPlPrice,
              has_list_price: Math.abs(itemPlPrice - basePrice) > 0.001,
            };
          }
        }
      }

      const lineResult = this.applyPricingRulesToItem(
        item,
        product,
        priceTyped ? [] : activeRules,
        invoiceContext,
        skuQuantityTotals,
        preResolved
      );

      grossSubtotal += this.cents(lineResult.quantity * lineResult.unit_price);
      netSubtotal += lineResult.line_subtotal;
      netTax += lineResult.tax_amount;
      netDiscount += lineResult.discount_amount;

      for (const rule of lineResult.applied_rules) {
        const summaryKey = rule.rule_id ?? '';
        if (!rulesSummary[summaryKey]) {
          rulesSummary[summaryKey] = {
            rule_id: rule.rule_id,
            rule_name: rule.rule_name,
            rule_type: rule.rule_type,
            value: rule.value,
            discount_percentage: rule.discount_percentage,
            display_text: rule.display_text,
            total_discount_amount: 0,
            items_affected: 0,
          };
        }
        rulesSummary[summaryKey].total_discount_amount += rule.discount_amount;
        rulesSummary[summaryKey].items_affected++;
      }

      results.push({
        index: lineResult.index,
        product_id: lineResult.product_id,
        sku: lineResult.sku,
        quantity: lineResult.quantity,
        unit_price: lineResult.unit_price,
        discount_amount: lineResult.discount_amount,
        tax_amount: lineResult.tax_amount,
        total: lineResult.line_total,
        applied_rules: lineResult.applied_rules,
        list_price: lineResult.price_list_price,
        price_list_id: lineResult.price_list_id,
        tax_rate_id: lineResult.tax_rate_id,
        tax_rate_type: lineResult.tax_rate_type,
        tax_rate_value: lineResult.tax_rate_value,
        cost_price: lineResult.cost_price,
        below_cost: lineResult.below_cost,
        price_overridden: priceTyped,
        unit_price_with_tax: priceTyped
          ? (typedPrice !== null
              ? typedPrice
              : typedPriceShown(
                  lineResult.unit_price,
                  this.resolveItemTaxRate(item, product),
                  this.settings.tax_inclusive_pricing,
                ))
          : null,
      });
    }

    Object.keys(rulesSummary).forEach(id => {
      rulesSummary[id].total_discount_amount = this.cents(rulesSummary[id].total_discount_amount);
    });

    return {
      applied_rules: Object.values(rulesSummary),
      items: results,
      totals: {
        gross_subtotal: this.cents(grossSubtotal),
        subtotal: this.cents(netSubtotal),
        discount: this.cents(netDiscount),
        tax_amount: this.cents(netTax),
        total: this.cents(this.cents(netSubtotal) + this.cents(netTax)),
      },
    };
  }

  public resolveProductPrice(
    product: CachedProduct | null,
    client: CachedClient | null,
    invoicePriceList: CachedPriceList | null,
    skipClientPriceList: boolean
  ): { unit_price: number; price_list_price: number | null; has_list_price: boolean } {
    if (!product) {
      return { unit_price: 0, price_list_price: null, has_list_price: false };
    }

    const basePrice = product.base_price;
    let unitPrice = basePrice;
    let priceListPrice: number | null = null;
    let hasListPrice = false;

    if (invoicePriceList && invoicePriceList.is_active) {
      priceListPrice = this.resolvePriceListPrice(product, invoicePriceList);
      if (priceListPrice !== null) {
        unitPrice = priceListPrice;
        hasListPrice = Math.abs(priceListPrice - basePrice) > 0.001;
      }
    }

    if (priceListPrice === null && !skipClientPriceList && client?.price_list_id) {
      const clientPriceList = this.priceLists.get(client.price_list_id);
      if (clientPriceList && clientPriceList.is_active) {
        priceListPrice = this.resolvePriceListPrice(product, clientPriceList);
        if (priceListPrice !== null) {
          unitPrice = priceListPrice;
          hasListPrice = Math.abs(priceListPrice - basePrice) > 0.001;
        }
      }
    }

    if (priceListPrice === null) {
      const defaultPL = Array.from(this.priceLists.values()).find(pl => pl.is_default && pl.is_active);
      if (defaultPL) {
        priceListPrice = this.resolvePriceListPrice(product, defaultPL);
        if (priceListPrice !== null) {
          unitPrice = priceListPrice;
          hasListPrice = Math.abs(priceListPrice - basePrice) > 0.001;
        }
      }
    }

    if (priceListPrice === null && this.settings.current_store_id) {
      unitPrice = this.storeOrBasePrice(product);
    }

    return { unit_price: unitPrice, price_list_price: priceListPrice, has_list_price: hasListPrice };
  }

  /**
   * The product's own price at the current store, falling back to its base.
   *
   * What a line is worth once every price list is out of the picture — either
   * because none matched, or because the line opted out with
   * ITEM_PRICE_LIST_NONE.
   *
   * A store price of zero is what a seed or an import leaves on goods the store
   * does not sell, not an offer to give them away, so the base price takes over:
   * `Product::getPriceForStore` and the service's own pivot fallback both test
   * the figure is above zero rather than merely present.
   */
  private storeOrBasePrice(product: CachedProduct): number {
    if (this.settings.current_store_id) {
      const storeOverride = product.stores?.find(s => s.id === this.settings.current_store_id);
      if (storeOverride && storeOverride.price !== null && storeOverride.price !== undefined && storeOverride.price > 0) {
        return storeOverride.price;
      }
    }
    return product.base_price;
  }

  /**
   * Overrides for one product, indexed by product on first use.
   *
   * A tenant's override table runs to one row per product per list — 216k rows
   * on the catalogue this was profiled against — and resolving a price scanned
   * the whole array twice per product. Pricing a hundred-card grid meant tens of
   * millions of comparisons. The index is keyed on the price-list object itself
   * so it survives across calculator instances, which are built per product;
   * replacing the object (a resync, a changed list) drops the stale entry.
   */
  private overridesFor(priceList: CachedPriceList, productId: string): PriceListOverride[] {
    let index = OfflinePricingCalculator.overrideIndex.get(priceList);
    if (!index) {
      index = new Map();
      for (const override of priceList.overrides) {
        const bucket = index.get(override.product_id);
        if (bucket) bucket.push(override);
        else index.set(override.product_id, [override]);
      }
      OfflinePricingCalculator.overrideIndex.set(priceList, index);
    }
    return index.get(productId) || [];
  }

  private resolvePriceListPrice(product: CachedProduct, priceList: CachedPriceList): number | null {
    const candidates = this.overridesFor(priceList, product.id);
    if (candidates.length === 0) return null;

    if (this.settings.current_store_id) {
      const override = candidates.find(o => o.store_id === this.settings.current_store_id);
      if (override && override.price !== null) return override.price;
    }
    const globalOverride = candidates.find(o => o.store_id === null);
    if (globalOverride && globalOverride.price !== null) return globalOverride.price;

    return null;
  }

  private applyPricingRulesToItem(
    item: any,
    product: CachedProduct | null,
    rules: CachedPricingRule[],
    invoiceContext: any,
    skuQuantityTotals: Record<string, number>,
    preResolvedPrice: any
  ): any {
    const quantity = Math.max(item.quantity, 0);
    let unitPrice = preResolvedPrice.unit_price;
    const priceListPrice = preResolvedPrice.price_list_price;
    const hasListPrice = preResolvedPrice.has_list_price;

    const productTags = this.extractProductTags(product);
    const sku = item.sku || product?.sku || null;

    const context = {
      ...invoiceContext,
      product: {
        id: product?.id,
        sku,
        category: product?.category?.name || null,
        tags: productTags,
        tag: productTags[0] || null,
      },
      quantity,
      sku_total_quantity: sku ? (skuQuantityTotals[sku] ?? quantity) : quantity,
    };

    let effectivePrice = unitPrice;
    let appliedRules: any[] = [];
    let rulesDiscount = 0;

    for (const rule of rules) {
      if (!this.evaluateConditionGroup(rule.conditions, context)) {
        continue;
      }

      const ruleValue = rule.rule_type === 'discount_fixed'
        ? this.fixedDiscountToTaxExclusive(rule.value, this.resolveItemTaxRateValue(item, product))
        : rule.value;
      const candidatePrice = Math.max(this.applyRuleToPrice(rule, effectivePrice, ruleValue), 0);
      const perUnitDiscount = Math.max(effectivePrice - candidatePrice, 0);

      if (perUnitDiscount <= 0) continue;

      const lineDiscount = this.precise(perUnitDiscount * quantity);
      let discountPercentage: number | null = null;
      let displayText = '';

      if (rule.rule_type === 'discount_percent') {
        discountPercentage = rule.value;
        displayText = `${rule.value.toFixed(2)}% off`;
      } else if (rule.rule_type === 'discount_fixed') {
        displayText = `$${rule.value.toFixed(2)} off`;
      } else if (rule.rule_type === 'special_price') {
        displayText = `Sale price -${rule.value.toFixed(2)}%`;
      }

      const ruleEntry = {
        rule_id: rule.id,
        rule_name: rule.name,
        rule_type: rule.rule_type,
        value: rule.value,
        discount_amount: lineDiscount,
        discount_percentage: discountPercentage,
        display_text: displayText,
        applied_at: new Date().toISOString(),
      };

      if (rule.rule_type === 'special_price') {
        ruleEntry.discount_amount = 0;
        effectivePrice = candidatePrice;
        unitPrice = candidatePrice;

        if (rule.is_stackable) {
          appliedRules.push(ruleEntry);
          continue;
        }

        appliedRules = [ruleEntry];
        rulesDiscount = 0;
        break;
      }

      if (rule.is_stackable) {
        appliedRules.push(ruleEntry);
        rulesDiscount += lineDiscount;
        effectivePrice = candidatePrice;
      } else {
        appliedRules = [ruleEntry];
        rulesDiscount = lineDiscount;
        effectivePrice = candidatePrice;
        break;
      }
    }

    const manualDiscountType = item.manual_discount_type || 'none';
    const manualDiscountValue = Math.max(item.manual_discount_value || 0, 0);
    let manualDiscount = 0;

    if (manualDiscountType !== 'none' && manualDiscountValue > 0 && quantity > 0) {
      const priceWasModified = hasListPrice || appliedRules.length > 0;

      if (this.settings.discount_applies_to === 'base_price' && priceWasModified) {
        // Ignored
      } else if (manualDiscountType === 'percentage') {
        manualDiscount = this.precise(unitPrice * quantity * (manualDiscountValue / 100));
      } else {
        manualDiscount = this.precise(this.fixedDiscountToTaxExclusive(
          manualDiscountValue,
          this.resolveItemTaxRateValue(item, product),
        ));
      }

      if (manualDiscount > 0) {
        appliedRules.push({
          rule_id: null,
          rule_name: manualDiscountType === 'percentage' ? `${manualDiscountValue.toFixed(2)}%` : manualDiscountValue.toFixed(2),
          rule_type: manualDiscountType === 'percentage' ? 'manual_percentage' : 'manual_fixed',
          value: manualDiscountValue,
          discount_amount: manualDiscount,
          discount_percentage: manualDiscountType === 'percentage' ? manualDiscountValue : null,
          display_text: manualDiscountType === 'percentage' ? `${manualDiscountValue.toFixed(2)}% off` : `$${manualDiscountValue.toFixed(2)} off`,
          applied_at: new Date().toISOString(),
        });
      }
    }

    const existingDiscount = Math.max(item.discount_amount || 0, 0);
    let totalDiscount = this.precise(Math.min(existingDiscount + rulesDiscount + manualDiscount, quantity * unitPrice));

    const costPrice = this.netUnitCost(product, item);

    if (costPrice !== null && costPrice > 0 && quantity > 0 && !this.settings.can_sell_below_cost) {
      const maxAllowedDiscount = Math.max((unitPrice - costPrice) * quantity, 0);
      if (totalDiscount > maxAllowedDiscount + 0.001) {
        totalDiscount = this.cents(maxAllowedDiscount);
      }
    }

    let belowCost = false;
    if (costPrice !== null && costPrice > 0 && quantity > 0) {
      const effectiveUnitPrice = (quantity * unitPrice - totalDiscount) / quantity;
      belowCost = effectiveUnitPrice < costPrice - 0.001;
    }

    const lineNet = Math.max(quantity * unitPrice - totalDiscount, 0);
    const lineSubtotal = this.cents(lineNet);
    const taxDetails = this.resolveItemTax(product, item, lineNet, quantity);

    return {
      index: item.index,
      product_id: item.product_id,
      sku,
      quantity,
      unit_price: unitPrice,
      discount_amount: totalDiscount,
      tax_amount: taxDetails.amount,
      line_subtotal: lineSubtotal,
      line_total: this.cents(lineSubtotal + taxDetails.amount),
      applied_rules: appliedRules,
      price_list_price: hasListPrice ? priceListPrice : null,
      price_list_id: item.price_list_id || null,
      tax_rate_id: taxDetails.id,
      tax_rate_type: taxDetails.type,
      tax_rate_value: taxDetails.value,
      tax_rate_compound: taxDetails.compound,
      cost_price: costPrice,
      below_cost: belowCost,
    };
  }

  private isRuleValid(rule: CachedPricingRule): boolean {
    if (!rule.is_active) return false;
    const now = this.pricedAt();
    if (rule.valid_from && new Date(rule.valid_from) > now) return false;
    if (rule.valid_to && new Date(rule.valid_to) < now) return false;
    return true;
  }

  /**
   * The instant this cart is priced at: `evaluated_at` where one was given, else now.
   *
   * An unreadable one is the clock, never 1970 — that would expire every rule
   * the tenant has.
   */
  private pricedAt(): Date {
    const given = this.settings.evaluated_at ? new Date(this.settings.evaluated_at) : null;

    return given && !Number.isNaN(given.getTime()) ? given : new Date();
  }

  private evaluateConditionGroup(conditions: PricingConditionGroup | null, context: any): boolean {
    if (!conditions) return true;

    if (conditions.all) {
      for (const cond of conditions.all) {
        if ('field' in cond) {
          if (!this.evaluateCondition(cond as PricingCondition, context)) return false;
        } else {
          if (!this.evaluateConditionGroup(cond, context)) return false;
        }
      }
      return true;
    }

    if (conditions.any) {
      for (const cond of conditions.any) {
        if ('field' in cond) {
          if (this.evaluateCondition(cond as PricingCondition, context)) return true;
        } else {
          if (this.evaluateConditionGroup(cond, context)) return true;
        }
      }
      return false;
    }

    if ('field' in conditions) {
      return this.evaluateCondition(conditions as unknown as PricingCondition, context);
    }

    return true;
  }

  private evaluateCondition(condition: PricingCondition, context: any): boolean {
    const { field, operator, value } = condition;
    const contextValue = dataGet(context, field);

    if (Array.isArray(contextValue)) {
      const haystack = contextValue.map(item => String(item).trim());
      if (['in', 'not_in'].includes(operator)) {
        const needles = Array.isArray(value) ? value.map(i => String(i).trim()) : [String(value).trim()];
        const intersect = haystack.filter(val => needles.includes(val));
        return operator === 'in' ? intersect.length > 0 : intersect.length === 0;
      }
      const needle = String(Array.isArray(value) ? value[0] : value).trim();
      const exists = haystack.includes(needle);
      switch (operator) {
        case 'equals':
        case '=':
        case 'contains':
          return exists;
        case 'not_equals':
        case '!=':
        case 'not_contains':
          return !exists;
        default:
          return false;
      }
    }

    switch (operator) {
      case 'equals':
      case '=':
        return contextValue == value;
      case 'not_equals':
      case '!=':
        return contextValue != value;
      case 'greater_than':
      case '>':
        return contextValue > value;
      case 'greater_than_or_equal':
      case '>=':
        return contextValue >= value;
      case 'less_than':
      case '<':
        return contextValue < value;
      case 'less_than_or_equal':
      case '<=':
        return contextValue <= value;
      case 'contains':
        return typeof contextValue === 'string' && contextValue.includes(String(value));
      case 'not_contains':
        return typeof contextValue === 'string' && !contextValue.includes(String(value));
      case 'in':
        return Array.isArray(value) && value.some(entry => entry == contextValue);
      case 'not_in':
        return Array.isArray(value) && !value.some(entry => entry == contextValue);
      default:
        return false;
    }
  }

  /**
   * What one unit of a line actually cost this store, ready to sit next to a
   * net price. Port of LineCostFloor::netUnitCost() and CostingPolicy.
   *
   * Two conversions have to happen and the till was doing neither. The store's
   * own cost wins over the product's global one, so a product costing 40.00
   * everywhere and 70.00 here was floored at 40.00 and sold below what it cost.
   * And costs are *stored* tax-inclusive while prices are net, so a cost of
   * 46.00 on a 15% line is 40.00 of goods — comparing the stored figure floored
   * the wrong prices by the tax.
   *
   * A fixed-amount tax has no proportional factor to remove, so the stored
   * figure is left alone; the resulting floor understates, which is the safe
   * direction, and it is what the server does.
   */
  private netUnitCost(product: CachedProduct | null, item: any): number | null {
    if (!product) return null;

    const storeId = this.settings.current_store_id;
    const storeRow = storeId ? (product.stores || []).find(store => store.id === storeId) : undefined;
    const storedCost = storeRow?.cost !== undefined && storeRow?.cost !== null
      ? Number(storeRow.cost)
      : (product.base_cost ?? null);

    if (storedCost === null || !Number.isFinite(storedCost)) return null;

    const ratePercent = this.resolveItemTaxRateValue(item, product);

    return ratePercent > 0 ? storedCost / (1 + ratePercent / 100) : storedCost;
  }

  /**
   * @param ruleValue the rule's value already converted to the basis the line
   *   is computed in, which is not always the value the operator typed.
   */
  private applyRuleToPrice(rule: CachedPricingRule, basePrice: number, ruleValue: number): number {
    switch (rule.rule_type) {
      case 'discount_percent':
        return basePrice * (1 - ruleValue / 100);
      case 'discount_fixed':
        return Math.max(0, basePrice - ruleValue);
      case 'special_price':
        return basePrice * (1 - Math.min(Math.max(ruleValue, 0), 100) / 100);
      default:
        return basePrice;
    }
  }

  /**
   * A fixed discount amount is typed in the basis the operator is looking at.
   *
   * Port of FixedDiscountBasis::toTaxExclusive(). Lines are always computed net
   * and taxed afterwards, but under tax-inclusive pricing the prices on screen
   * are gross, so "50 off" means the customer pays 50 less than the figure they
   * were quoted. The manual discount below already converted; a rule-driven one
   * did not, so the same rule took 50.00 off the net here and 43.48 on the
   * server. A percentage needs no conversion.
   */
  private fixedDiscountToTaxExclusive(amount: number, taxRatePercent: number): number {
    if (amount <= 0 || taxRatePercent <= 0 || !this.settings.tax_inclusive_pricing) {
      return amount;
    }

    return amount / (1 + taxRatePercent / 100);
  }

  /**
   * The tax a line owes: the rate the line carries, else the product's own.
   *
   * A product whose `tax_rate_id` is not in the local table is taxed nothing,
   * as `ProductLineTax::amount` taxes nothing when the relation is empty. The
   * tenant's `is_default` rate used to stand in, which turned an incomplete
   * `tax-rates` pull into a plausible wrong figure on the receipt and in the
   * tenant database; no tax at all is the discrepancy a cashier can see.
   */
  private resolveItemTax(product: CachedProduct | null, item: any, lineSubtotal: number, quantity: number): any {
    const taxRateId = item.tax_rate_id || null;
    const taxRateType = this.normaliseTaxRateType(item.tax_rate_type);
    const taxRateValue = item.tax_rate_value !== undefined ? item.tax_rate_value : null;
    const taxRateCompound = item.tax_rate_compound !== undefined ? item.tax_rate_compound : false;

    if (taxRateType && taxRateValue !== null) {
      return {
        amount: this.calculateTaxFromRate(taxRateType, taxRateValue, lineSubtotal, quantity),
        id: taxRateId,
        type: taxRateType,
        value: taxRateValue,
        compound: taxRateCompound,
      };
    }

    if (product && product.tax_rate_id) {
      const taxRate = this.taxRates.get(product.tax_rate_id);
      if (taxRate) {
        return {
          amount: this.calculateProductTax(product, taxRate, lineSubtotal, quantity),
          id: taxRate.id,
          type: taxRate.calculation_type,
          value: taxRate.tax_rate,
          compound: taxRate.compound,
        };
      }
    }

    return {
      amount: this.calculateTaxFromRate(taxRateType, taxRateValue, lineSubtotal, quantity),
      id: taxRateId,
      type: taxRateType,
      value: taxRateValue,
      compound: taxRateCompound,
    };
  }

  private calculateProductTax(product: CachedProduct, taxRate: CachedTaxRate, lineSubtotal: number, quantity: number): number {
    const context = {
      quantity,
      amount: lineSubtotal,
      product_category: product.category?.name || null,
    };

    if (this.hasTaxExemptions(taxRate, context)) {
      return 0;
    }

    return this.calculateTaxFromRate(taxRate.calculation_type, taxRate.tax_rate, lineSubtotal, quantity);
  }

  private hasTaxExemptions(taxRate: CachedTaxRate, context: any): boolean {
    const exemptions = taxRate.rules?.exemptions || [];
    const str = (val: any) => (val === null || val === undefined ? '' : String(val));
    for (const rule of exemptions) {
      const type = rule.type;
      const value = rule.value;
      const match =
        (type === 'customer_type' && str(context.customer_type) === str(value)) ||
        (type === 'product_category' && str(context.product_category) === str(value)) ||
        (type === 'amount_threshold' && (context.amount ?? 0) >= parseFloat(value)) ||
        (type === 'location' && str(context.location) === str(value));

      if (match) return true;
    }
    return false;
  }

  private calculateTaxFromRate(type: string | null, rateValue: number | null, lineSubtotal: number, quantity: number): number {
    if (!type || rateValue === null) return 0;
    if (type === 'fixed_amount') {
      return this.cents(Math.max(rateValue * Math.max(quantity, 1), 0));
    }
    return percentageTax(lineSubtotal, rateValue, this.settings.tax_inclusive_pricing);
  }

  /**
   * The rate a typed price is converted through: the line's own where it carries one, else the
   * product's. Port of the resolution in TypedPrices::netFromTyped(), which reads the rate's
   * calculation type as well as its number — a fixed-amount rate is added per unit rather than
   * taken as a proportion, so the two cannot be collapsed into a percentage.
   */
  private resolveItemTaxRate(item: any, product: CachedProduct | null): LineTaxRate {
    const itemType = this.normaliseTaxRateType(item.tax_rate_type);
    if (itemType && item.tax_rate_value !== null && item.tax_rate_value !== undefined) {
      return { type: itemType, value: item.tax_rate_value };
    }

    const taxRate = product?.tax_rate_id ? this.taxRates.get(product.tax_rate_id) : undefined;

    return taxRate ? { type: taxRate.calculation_type, value: taxRate.tax_rate } : { type: null, value: null };
  }

  private resolveItemTaxRateValue(item: any, product: CachedProduct | null): number {
    if (item.tax_rate_type === 'percentage' && item.tax_rate_value !== null) {
      return item.tax_rate_value;
    }
    if (product && product.tax_rate_id) {
      const taxRate = this.taxRates.get(product.tax_rate_id);
      if (taxRate && taxRate.calculation_type === 'percentage') {
        return taxRate.tax_rate;
      }
    }
    return 0;
  }

  /**
   * Lowercase and validate an item's tax type, as the backend normaliser does.
   * Anything outside the accepted set resolves to null so the line falls back
   * to the product's own rate.
   */
  private normaliseTaxRateType(value: any): 'percentage' | 'fixed_amount' | null {
    const lowered = typeof value === 'string' ? value.toLowerCase() : null;
    return lowered === 'percentage' || lowered === 'fixed_amount' ? lowered : null;
  }

  private normalisePreviewItems(items: any[]): any[] {
    return items.map((item, index) => {
      const quantity = Math.max(1, Math.round(this.parseNum(item.quantity, 1)));
      return {
        index: item.index !== undefined ? item.index : index,
        id: item.id || null,
        product_id: item.product_id || null,
        sku: item.sku ? item.sku.trim() : null,
        quantity,
        unit_price: this.parseNum(item.unit_price, 0),
        discount_amount: this.parseNum(item.discount_amount, 0),
        // Missing here previously — the backend's equivalent normaliser
        // includes it (TenantInvoiceService::normalisePreviewItems()), and
        // calculateBasePreviewTotals() below reads item.tax_amount to build
        // the invoice.total/quote.total context field pricing rules can key
        // on. Without it, that running total was always short by tax,
        // so a rule gated on the full total (e.g. "invoice.total >= 900")
        // could fire on the server and not offline, for the identical order.
        tax_amount: this.parseNum(item.tax_amount, 0),
        tax_rate_id: item.tax_rate_id || null,
        tax_rate_type: this.normaliseTaxRateType(item.tax_rate_type),
        tax_rate_value: item.tax_rate_value !== undefined ? this.parseNum(item.tax_rate_value, null) : null,
        tax_rate_compound: !!item.tax_rate_compound,
        manual_discount_type: ['none', 'percentage', 'fixed'].includes(item.manual_discount_type) ? item.manual_discount_type : 'none',
        manual_discount_value: this.parseNum(item.manual_discount_value, 0),
        price_list_id: item.price_list_id || null,
        price_overridden: item.price_overridden === true,
        unit_price_with_tax: item.unit_price_with_tax !== undefined
          ? this.parseNum(item.unit_price_with_tax, null)
          : null,
      };
    });
  }

  private normaliseTags(tags: any[]): string[] {
    return Array.from(new Set(tags.filter(t => typeof t === 'string' && t.trim() !== '').map(t => t.trim())));
  }

  private calculateSkuQuantityTotals(items: any[]): Record<string, number> {
    const totals: Record<string, number> = {};
    for (const item of items) {
      const product = item.product_id ? this.products.get(item.product_id) || null : null;
      const sku = item.sku || product?.sku || null;
      if (!sku) continue;
      totals[sku] = (totals[sku] || 0) + item.quantity;
    }
    return totals;
  }

  private calculateBasePreviewTotals(items: any[]): { subtotal: number; tax: number } {
    let subtotal = 0;
    let tax = 0;
    for (const item of items) {
      const quantity = item.quantity || 0;
      const unitPrice = item.unit_price || 0;
      const discount = this.cents(item.discount_amount || 0);
      const taxAmount = this.cents(item.tax_amount || 0);
      subtotal += this.cents(Math.max(quantity * unitPrice - discount, 0));
      tax += taxAmount;
    }
    return { subtotal: this.cents(subtotal), tax: this.cents(tax) };
  }

  private buildClientContext(client: CachedClient | null): any {
    return {
      id: client?.id || null,
      name: client?.name || null,
      type: client?.type || null,
      tags: client?.tags || [],
      tag: client?.tags[0] || null,
    };
  }

  /**
   * The tags a rule conditioned on `product.tags` matches against.
   *
   * The server reads the product's own `tags` column; this read only
   * `attributes.tags`, which sync has never populated. A tenant tagging
   * products for a rule therefore had it apply on the web and not at the till.
   * `attributes` stays as a fallback so a terminal holding rows cached before
   * the column was sent keeps whatever it had.
   */
  private extractProductTags(product: CachedProduct | null): string[] {
    if (!product) return [];
    const tagsVal = product.tags ?? product.attributes?.tags ?? product.attributes?.tag ?? [];
    if (typeof tagsVal === 'string') {
      return tagsVal.split(',').map(t => t.trim()).filter(t => t !== '');
    }
    return Array.isArray(tagsVal) ? tagsVal.map(t => String(t).trim()).filter(t => t !== '') : [];
  }

  private parseNum(val: any, fallback: any): any {
    if (val === null || val === undefined || val === '') return fallback;
    const parsed = parseFloat(String(val).replace(/,/g, '.'));
    return isNaN(parsed) ? fallback : parsed;
  }

  /** Money on a sales document settles to whole cents, as App\Support\Pricing\Money does on the server. */
  private cents(val: number): number {
    return cents(val);
  }

  private precise(val: number): number {
    return precise(val);
  }
}
