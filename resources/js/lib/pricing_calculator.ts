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
  attributes: {
    tags?: string | string[];
    [key: string]: any;
  } | null;
  stores?: Array<{ id: string; price: number | null }>;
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
}

function dataGet(obj: any, path: string): any {
  if (!obj) return undefined;
  return path.split('.').reduce((acc, part) => {
    if (acc === null || acc === undefined) return undefined;
    return acc[part];
  }, obj);
}

export class OfflinePricingCalculator {
  constructor(
    private products: Map<string, CachedProduct>,
    private clients: Map<string, CachedClient>,
    private priceLists: Map<string, CachedPriceList>,
    private pricingRules: CachedPricingRule[],
    private taxRates: Map<string, CachedTaxRate>,
    private settings: LocalAccountingSettings
  ) {}

  public preview(payload: any): any {
    const rawItems = Array.isArray(payload.items) ? payload.items : [];
    const items = this.normalisePreviewItems(rawItems);
    const client = payload.client_id ? this.clients.get(payload.client_id) || null : null;
    const invoiceTags = this.normaliseTags(payload.tags || []);
    
    // Ties break on id, matching the backend's orderBy('priority','desc')
    // ->orderBy('id'). Code-unit comparison rather than localeCompare, so the
    // ordering matches SQL's byte ordering over these ids.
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
      const itemPriceList = item.price_list_id ? this.priceLists.get(item.price_list_id) || null : null;

      let preResolved = this.resolveProductPrice(product, client, invoicePriceList, skipClientPriceList);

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

      const lineResult = this.applyPricingRulesToItem(
        item,
        client,
        product,
        activeRules,
        invoiceContext,
        skuQuantityTotals,
        preResolved
      );

      grossSubtotal += lineResult.quantity * lineResult.unit_price;
      netSubtotal += lineResult.line_subtotal;
      netTax += lineResult.tax_amount;
      netDiscount += lineResult.discount_amount;

      for (const rule of lineResult.applied_rules) {
        // Manual discounts carry a null rule_id. PHP keys the summary on that
        // null, which PHP arrays coerce to '', collecting every manual
        // discount into one row; skipping them here left the desktop summary
        // missing a row the server reports.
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
        // The resolved tax rate travels with the line so callers can persist it
        // instead of guessing. useSync.ts fell back to a hardcoded 15% for want
        // of exactly this.
        tax_rate_id: lineResult.tax_rate_id,
        tax_rate_type: lineResult.tax_rate_type,
        tax_rate_value: lineResult.tax_rate_value,
        cost_price: lineResult.cost_price,
        below_cost: lineResult.below_cost,
      });
    }

    Object.keys(rulesSummary).forEach(id => {
      rulesSummary[id].total_discount_amount = this.round(rulesSummary[id].total_discount_amount, 4);
    });

    return {
      applied_rules: Object.values(rulesSummary),
      items: results,
      totals: {
        gross_subtotal: this.round(grossSubtotal, 4),
        subtotal: this.round(netSubtotal, 4),
        discount: this.round(netDiscount, 4),
        tax_amount: this.round(netTax, 4),
        total: this.round(netSubtotal + netTax, 4),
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
      const storeOverride = product.stores?.find(s => s.id === this.settings.current_store_id);
      if (storeOverride && storeOverride.price !== null) {
        unitPrice = storeOverride.price;
      }
    }

    return { unit_price: unitPrice, price_list_price: priceListPrice, has_list_price: hasListPrice };
  }

  private resolvePriceListPrice(product: CachedProduct, priceList: CachedPriceList): number | null {
    if (this.settings.current_store_id) {
      const override = priceList.overrides.find(
        o => o.product_id === product.id && o.store_id === this.settings.current_store_id
      );
      if (override && override.price !== null) return override.price;
    }
    const globalOverride = priceList.overrides.find(
      o => o.product_id === product.id && o.store_id === null
    );
    if (globalOverride && globalOverride.price !== null) return globalOverride.price;

    return null;
  }

  private applyPricingRulesToItem(
    item: any,
    client: CachedClient | null,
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

      const candidatePrice = Math.max(this.applyRuleToPrice(rule, effectivePrice), 0);
      const perUnitDiscount = Math.max(effectivePrice - candidatePrice, 0);

      if (perUnitDiscount <= 0) continue;

      const lineDiscount = this.round(perUnitDiscount * quantity, 4);
      let discountPercentage: number | null = null;
      let displayText = '';

      if (rule.rule_type === 'discount_percent') {
        discountPercentage = rule.value;
        displayText = `${rule.value.toFixed(2)}% off`;
      } else if (rule.rule_type === 'discount_fixed') {
        displayText = `$${rule.value.toFixed(2)} off`;
      } else if (rule.rule_type === 'special_price') {
        displayText = `${rule.value.toFixed(2)}% override`;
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

        // A non-stackable rule discards whatever stacked ahead of it, the same
        // way rulesDiscount is replaced rather than added to. Appending here
        // credited overridden rules in the summary for discount the line never
        // received.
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
        manualDiscount = this.round(unitPrice * quantity * (manualDiscountValue / 100), 4);
      } else {
        let fixedAmount = manualDiscountValue;
        if (this.settings.tax_inclusive_pricing) {
          const taxRateVal = this.resolveItemTaxRateValue(item, product);
          if (taxRateVal > 0) {
            fixedAmount = fixedAmount / (1 + taxRateVal / 100);
          }
        }
        manualDiscount = this.round(fixedAmount, 4);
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

    // A discount already on the incoming line is folded in, matching
    // $existingDiscount + $rulesDiscount + $manualDiscount server-side. The POS
    // payload doesn't set this today, but dropping it silently lost the
    // discount for any caller that did.
    const existingDiscount = Math.max(item.discount_amount || 0, 0);
    let totalDiscount = Math.min(existingDiscount + rulesDiscount + manualDiscount, quantity * unitPrice);

    const costPrice = product ? product.base_cost : null;
    let belowCost = false;

    if (costPrice !== null && costPrice > 0 && quantity > 0 && !this.settings.can_deep_discount) {
      const maxAllowedDiscount = Math.max((unitPrice - costPrice) * quantity, 0);
      if (totalDiscount > maxAllowedDiscount + 0.001) {
        totalDiscount = this.round(maxAllowedDiscount, 4);
        belowCost = true;
      }
    }

    const lineSubtotal = Math.max(quantity * unitPrice - totalDiscount, 0);
    const taxDetails = this.resolveItemTax(product, item, lineSubtotal, quantity);

    return {
      index: item.index,
      product_id: item.product_id,
      sku,
      quantity,
      unit_price: unitPrice,
      discount_amount: this.round(totalDiscount, 4),
      tax_amount: taxDetails.amount,
      line_subtotal: this.round(lineSubtotal, 4),
      line_total: this.round(lineSubtotal + taxDetails.amount, 4),
      applied_rules: appliedRules,
      price_list_price: hasListPrice ? priceListPrice : null,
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
    const now = new Date();
    if (rule.valid_from && new Date(rule.valid_from) > now) return false;
    if (rule.valid_to && new Date(rule.valid_to) < now) return false;
    return true;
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
      // Unlisted operators fail closed. This was a ternary, so anything that
      // wasn't equals/=/contains fell through to !exists — a comparison
      // operator aimed at a tags field applied the rule here while the backend
      // (whose match arm defaults to false) ignored it.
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
      // eslint-disable-next-line eqeqeq -- PHP's in_array() is called without
      // the strict flag, so "5" matches 5 there. includes() is always strict,
      // which silently dropped rules whose stored value type differed from the
      // context value's.
      case 'in':
        return Array.isArray(value) && value.some(entry => entry == contextValue);
      case 'not_in':
        return Array.isArray(value) && !value.some(entry => entry == contextValue);
      default:
        return false;
    }
  }

  private applyRuleToPrice(rule: CachedPricingRule, basePrice: number): number {
    switch (rule.rule_type) {
      case 'discount_percent':
        return basePrice * (1 - rule.value / 100);
      case 'discount_fixed':
        return Math.max(0, basePrice - rule.value);
      case 'special_price':
        return Math.max(0, basePrice * (1 - rule.value / 100));
      default:
        return basePrice;
    }
  }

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
      // A product carrying a tax_rate_id is taxable, so a rate missing from the
      // synced map is a sync gap, not an exemption. Falling through to the
      // empty branch below billed it at zero tax; the tenant default is the
      // closest correct answer available offline.
      const taxRate = this.taxRates.get(product.tax_rate_id)
        ?? Array.from(this.taxRates.values()).find(rate => rate.is_default);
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
    // Absent context values coerce to '' before comparing, and 'location' is
    // handled rather than ignored — both to match checkExemptionRule() on the
    // backend, where an uncategorised product compares as '' and not null.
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
      return this.round(Math.max(rateValue * Math.max(quantity, 1), 0), 4);
    }
    return this.round(Math.max(lineSubtotal * (rateValue / 100), 0), 4);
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
        // Lowercased before the enum check, matching strtolower() in the
        // backend normaliser. Comparing the raw value meant a type like
        // 'FIXED_AMOUNT' was discarded here and the line silently fell back to
        // the product's rate.
        tax_rate_type: this.normaliseTaxRateType(item.tax_rate_type),
        tax_rate_value: item.tax_rate_value !== undefined ? this.parseNum(item.tax_rate_value, null) : null,
        tax_rate_compound: !!item.tax_rate_compound,
        manual_discount_type: ['none', 'percentage', 'fixed'].includes(item.manual_discount_type) ? item.manual_discount_type : 'none',
        manual_discount_value: this.parseNum(item.manual_discount_value, 0),
        price_list_id: item.price_list_id || null,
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
      const discount = item.discount_amount || 0;
      const taxAmount = item.tax_amount || 0;
      subtotal += Math.max(quantity * unitPrice - discount, 0);
      tax += taxAmount;
    }
    return { subtotal: this.round(subtotal, 4), tax: this.round(tax, 4) };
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

  private extractProductTags(product: CachedProduct | null): string[] {
    if (!product) return [];
    const tagsVal = product.attributes?.tags || product.attributes?.tag || [];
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

  private round(val: number, decimals: number): number {
    // Half away from zero, matching PHP's round(). Math.round() breaks ties
    // toward +Infinity, which parts from the backend on negative halves.
    const factor = Math.pow(10, decimals);
    const scaled = Math.abs(val) * factor;
    const rounded = Math.round(scaled + Number.EPSILON) / factor;
    return val < 0 ? -rounded : rounded;
  }
}
