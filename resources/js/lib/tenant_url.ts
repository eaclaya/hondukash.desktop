/**
 * The server a tenant code points at.
 *
 * Anything that is not a URL resolves against the hosted domain, so on a
 * self-hosted, on-prem or staging deployment a plain `demo` silently reaches
 * production — and the endpoint probe then reports it healthy, which reads as
 * confirmation the terminal is pointed somewhere correct. The rule lives here
 * so the tenant step can show the operator where they are about to send
 * credentials, instead of revealing it on the screen after.
 */
export function resolveTenantUrl(code: string): string {
  const trimmed = code.trim().toLowerCase();
  if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
    return trimmed.replace(/\/+$/, '');
  }
  if (trimmed === 'localhost') {
    return 'http://localhost:8000';
  }
  return `https://${trimmed}.hondukash.com`;
}
