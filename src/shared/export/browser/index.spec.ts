import { expect, it } from 'bun:test';
import { generatePreviewForSW } from './index';

it('keeps the original video handle only for browser previews and exports ordinary files as bytes', async () => {
    const video = new Blob(['video'], { type: 'video/mp4' });
    const image = new Blob(['photo'], { type: 'image/jpeg' });
    const doc = { projectId: 'demo', getMetadata: () => new Map(), getNavigation: () => [] };
    const assets = {
        getProjectAssets: async () => [],
        getAllAssetsMetadata: () => [
            { id: 'clip', filename: 'clip.mp4', mime: video.type },
            { id: 'photo', filename: 'photo.jpg', mime: image.type },
        ],
        getBlobForExport: async (id: string) => (id === 'clip' ? video : image),
    };

    for (const nativeMedia of [true, false]) {
        const result = await generatePreviewForSW(doc, null, null, assets, { nativeMedia });
        expect(result.success).toBe(true);
        const files = Object.entries(result.files ?? {});
        const clip = files.find(([name]) => name.endsWith('clip.mp4'))?.[1];
        const photo = files.find(([name]) => name.endsWith('photo.jpg'))?.[1];
        if (nativeMedia) expect(clip).toBe(video);
        else expect(clip).toBeInstanceOf(ArrayBuffer);
        expect(photo).toBeInstanceOf(ArrayBuffer);
    }
});
