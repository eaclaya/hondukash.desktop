/**
 * The calendar day a sale belongs to, as the shop experienced it.
 *
 * The push used `new Date(created_at).toISOString().split('T')[0]`, which is
 * the date in UTC. Honduras is UTC−6, so every sale after 18:00 was filed on
 * the following day: it left the day's sales report, landed in a period that
 * may already be closed, and disagreed with the cash session it was taken in.
 * The receipt in the customer's hand said otherwise.
 *
 * Local components are read rather than the UTC ones, so the date is the one
 * on the till's own clock — the same day the cashier and the drawer are having.
 */
export function localIssueDate(value: string | number | Date): string {
  const date = value instanceof Date ? value : new Date(value);

  if (Number.isNaN(date.getTime())) {
    return localIssueDate(new Date());
  }

  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');

  return `${year}-${month}-${day}`;
}
