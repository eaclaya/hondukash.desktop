import type { CachedPricingRule, PricingCondition, PricingConditionGroup } from './pricing_calculator';

/**
 * The tags a document can carry, and which of them change what it costs.
 *
 * A pricing rule may be conditioned on `invoice.tags` — `ConditionEvaluator`
 * reads it through `data_get`, exactly as it reads `client.tags` — so the same
 * cart prices differently depending on what the document is tagged. The till
 * sent `tags: []` to its own preview and nothing at all to the push, so a
 * tag-gated rule fired on the web and never here, and the till stored the
 * untagged price.
 *
 * The tags on offer are read from the tenant's own rules rather than typed or
 * listed anywhere: the API owns them, and the only document tags that mean
 * anything at a till are the ones a rule here can answer to. A rule phrased
 * negatively (`not_in`, `!=`) fires on an untagged document already, so its
 * values are not offered — choosing one would only switch the rule off.
 */

const TAG_FIELDS = ['invoice.tags', 'invoice.tag'];

/** The operators a chosen tag can satisfy; `evaluateCondition` reads an array context for each. */
const AFFIRMATIVE = ['equals', '=', 'in', 'contains'];

const isCondition = (entry: PricingCondition | PricingConditionGroup): entry is PricingCondition =>
  'field' in entry;

const tagValues = (value: unknown): string[] =>
  (Array.isArray(value) ? value : [value])
    .filter((entry): entry is string | number => typeof entry === 'string' || typeof entry === 'number')
    .map(entry => String(entry).trim())
    .filter(entry => entry !== '');

function collect(conditions: PricingConditionGroup | PricingCondition | null | undefined, found: Set<string>): void {
  if (!conditions || typeof conditions !== 'object') return;

  if (isCondition(conditions as PricingCondition)) {
    const condition = conditions as PricingCondition;

    if (TAG_FIELDS.includes(condition.field) && AFFIRMATIVE.includes(condition.operator)) {
      tagValues(condition.value).forEach(tag => found.add(tag));
    }

    return;
  }

  const group = conditions as PricingConditionGroup;

  [...(group.all ?? []), ...(group.any ?? [])].forEach(entry => collect(entry, found));
}

/**
 * Every document tag a rule on this terminal keys on, in alphabetical order.
 *
 * Expired and inactive rules are included: a rule whose window opens tomorrow
 * is still a tag the shop uses, and the calculator decides on its own whether
 * a rule applies.
 */
export function offeredDocumentTags(rules: CachedPricingRule[]): string[] {
  const found = new Set<string>();

  rules.forEach(rule => collect(rule.conditions, found));

  return [...found].sort((a, b) => a.localeCompare(b));
}

/** The tags of a document as the preview and the push take them: trimmed, de-duplicated, in order. */
export function documentTags(tags: unknown): string[] {
  return [...new Set(tagValues(tags))];
}
