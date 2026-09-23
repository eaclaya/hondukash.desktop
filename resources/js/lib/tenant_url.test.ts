import { describe, expect, it } from 'vitest';
import { resolveTenantUrl } from './tenant_url';

describe('resolveTenantUrl', () => {
  it('sends a bare code to the hosted domain', () => {
    expect(resolveTenantUrl('demo')).toBe('https://demo.hondukash.com');
  });

  it('keeps a full url so a self-hosted tenant is reachable at all', () => {
    expect(resolveTenantUrl('http://demo.hondukash.test')).toBe('http://demo.hondukash.test');
    expect(resolveTenantUrl('https://pos.acme.example')).toBe('https://pos.acme.example');
  });

  it('strips trailing slashes so the probe path is not doubled', () => {
    expect(resolveTenantUrl('http://demo.hondukash.test///')).toBe('http://demo.hondukash.test');
  });

  it('treats localhost as the local api port', () => {
    expect(resolveTenantUrl('localhost')).toBe('http://localhost:8000');
  });

  it('normalises case and surrounding space the way the form submits it', () => {
    expect(resolveTenantUrl('  DEMO  ')).toBe('https://demo.hondukash.com');
    expect(resolveTenantUrl(' HTTP://Demo.Hondukash.Test ')).toBe('http://demo.hondukash.test');
  });
});
