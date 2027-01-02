import { describe, expect, it } from 'bun:test';
import { DEFERRED_SRC_ATTR } from '../protocol/messages';
import { deferProviderFrames } from './defer-frames';

/**
 * A host that serves the content document can take a provider's address out of `src`
 * before any browser parses it. The child puts a box there once the document runs; until
 * then, and if it never runs, the frame is an empty one and nobody was asked for anything.
 */
describe('deferProviderFrames', () => {
    it('sets a provider’s address aside, and leaves the rest of the tag as written', () => {
        const html =
            '<p>Before</p><iframe width="560" height="315" src="https://www.youtube.com/embed/aqz-KE-bpKQ?start=42&amp;rel=0" title="The water cycle" allowfullscreen></iframe><p>After</p>';

        expect(deferProviderFrames(html)).toBe(
            `<p>Before</p><iframe width="560" height="315" ${DEFERRED_SRC_ATTR}="https://www.youtube.com/embed/aqz-KE-bpKQ?start=42&amp;rel=0" title="The water cycle" allowfullscreen></iframe><p>After</p>`,
        );
    });

    it('knows every provider the registry knows, however the attribute is quoted', () => {
        const frames = [
            "<iframe src='https://player.vimeo.com/video/76979871?h=0a1b2c3d4e'></iframe>",
            '<IFRAME SRC=https://www.dailymotion.com/embed/video/x8abc12></IFRAME>',
            '<iframe\n    src = "//www.youtube-nocookie.com/embed/aqz-KE-bpKQ"></iframe>',
            '<iframe src="https://mediateca.educa.madrid.org/video/ywxnnec399bb1seu/fs"></iframe>',
        ];

        for (const frame of frames) {
            const deferred = deferProviderFrames(frame);
            expect(deferred).toContain(DEFERRED_SRC_ATTR);
            expect(deferred).not.toMatch(/\ssrc\s*=/i);
        }
    });

    /**
     * Only a video the host will offer a player for. A map, an applet, an H5P activity, a
     * page of the package and a document are the author's, exactly as written.
     */
    it('leaves every other frame exactly as written', () => {
        const html = [
            '<iframe src="https://www.geogebra.org/material/iframe/id/abc123"></iframe>',
            '<iframe src="https://www.openstreetmap.org/export/embed.html?bbox=1,2,3,4"></iframe>',
            '<iframe src="https://h5p.org/h5p/embed/612"></iframe>',
            '<iframe src="https://www.youtube.com/"></iframe>',
            '<iframe src="page2.html"></iframe>',
            '<iframe src="files/handout.pdf"></iframe>',
            '<iframe srcdoc="<p>https://www.youtube.com/embed/aqz-KE-bpKQ</p>"></iframe>',
            '<iframe data-src="https://www.youtube.com/embed/aqz-KE-bpKQ"></iframe>',
            '<a href="https://www.youtube.com/embed/aqz-KE-bpKQ">a link</a>',
            '<img src="https://www.youtube.com/embed/aqz-KE-bpKQ">',
        ].join('\n');

        expect(deferProviderFrames(html)).toBe(html);
    });

    it('does it for every such frame of a document, and only once', () => {
        const html =
            '<iframe src="https://www.youtube.com/embed/aqz-KE-bpKQ"></iframe><iframe src="https://vimeo.com/76979871"></iframe>';
        const once = deferProviderFrames(html);

        expect(once.split(DEFERRED_SRC_ATTR)).toHaveLength(3);
        expect(deferProviderFrames(once)).toBe(once);
    });

    it('is given anything and returns it, when there is nothing to do', () => {
        expect(deferProviderFrames('')).toBe('');
        expect(deferProviderFrames('<iframe>')).toBe('<iframe>');
        expect(deferProviderFrames('<iframe src="">')).toBe('<iframe src="">');
        expect(deferProviderFrames('<iframe src="https://[bad">')).toBe('<iframe src="https://[bad">');
    });
});
