import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

it('keeps processing mixed content after a website was replaced by the isolated viewer', () => {
    const source = readFileSync(fileURLToPath(import.meta.url).replace('.test.js', '.js'), 'utf8');
    const page = document.implementation.createHTMLDocument();
    page.body.innerHTML = `
        <div id="iframeWebsiteIdevice"><button>Play video</button></div>
        <div id="iframeWebsiteIdevice">
            <iframe></iframe>
            <div class="iframe-error-message"></div>
        </div>`;
    Object.defineProperty(page.querySelector('iframe'), 'src', { value: 'http://example.org/' });
    new Function('$', 'document', 'location', source)(ready => ready(), page, { protocol: 'https:' });
    expect(page.querySelector('button').textContent).toBe('Play video');
    expect(page.querySelector('iframe').style.display).toBe('none');
    expect(page.querySelector('.iframe-error-message').style.display).toBe('block');
});
