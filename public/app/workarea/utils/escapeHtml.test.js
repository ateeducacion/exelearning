import { expect, it } from 'vitest';
import { escapeHtml } from './escapeHtml.js';

it('escapes plain text for both HTML content and quoted attributes', () => {
    expect(escapeHtml("<'&\">")).toBe('&lt;&#39;&amp;&quot;&gt;');
    expect(escapeHtml(0)).toBe('0');
});
