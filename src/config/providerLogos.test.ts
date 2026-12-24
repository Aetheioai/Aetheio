import { describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { getCustomProviderLogo, getTemplateLogo } from './providerLogos';
import { CUSTOM_PROVIDER_TEMPLATES } from './customProviderTemplates';

const PUBLIC_ROOT = join(process.cwd(), 'public');

function assetExists(urlPath: string): boolean {
  return existsSync(join(PUBLIC_ROOT, urlPath.replace(/^\/+/, '')));
}

describe('provider logo mapping', () => {
  it('gives every custom provider template a logo that exists on disk', () => {
    const missing: string[] = [];
    for (const tpl of CUSTOM_PROVIDER_TEMPLATES) {
      if (tpl.id === 'custom') continue;
      const pair = getTemplateLogo(tpl.id);
      if (!pair) {
        missing.push(`${tpl.id} (no entry)`);
        continue;
      }
      if (!assetExists(pair.logo)) missing.push(`${tpl.id} (${pair.logo})`);
      if (pair.logoDark && !assetExists(pair.logoDark)) {
        missing.push(`${tpl.id} (${pair.logoDark})`);
      }
    }
    expect(missing).toEqual([]);
  });

  it('maps the four builtin provider templates to their assets', () => {
    for (const id of ['openai', 'openrouter', 'deepseek', 'anthropic-proxy']) {
      const pair = getTemplateLogo(id);
      expect(pair, `expected a logo for ${id}`).not.toBeNull();
      expect(assetExists(pair!.logo)).toBe(true);
    }
  });

  it('prefers a URL match over a name match', () => {
    // Name says Groq, URL says OpenAI — the URL is authoritative.
    const logo = getCustomProviderLogo({
      name: 'Groq Proxy',
      baseUrl: 'https://api.openai.com/v1',
    });
    expect(logo?.logo).toBe('/models/openai.webp');

    const nameOnly = getCustomProviderLogo({ name: 'Groq Proxy', baseUrl: 'https://example.com/v1' });
    expect(nameOnly?.logo).toContain('groq');
  });

  it('does not claim a local-server logo from a loose port in a name', () => {
    expect(getCustomProviderLogo({ name: 'Studio 1234', baseUrl: 'https://example.com/v1' })).toBeNull();
    expect(
      getCustomProviderLogo({ name: 'Local', baseUrl: 'http://localhost:1234/v1' })?.logo
    ).toContain('lmstudio');
  });
});
