import { expect, test } from 'bun:test';
import { strFromU8, unzipSync } from 'fflate';
import { MockAssetProvider, MockZipProvider } from './export-providers';

test('the exporter fixture preserves text and binary entries in the generated ZIP', async () => {
    const zip = new MockZipProvider();
    const media = Buffer.from([0, 128, 255]);
    zip.addFile('content.xml', '<title>Señal</title>');
    zip.addFile('content/resources/clip.mp4', media);

    expect(zip.hasFile('content.xml')).toBe(true);
    const files = unzipSync(await zip.generateAsync());
    expect(Object.keys(files)).toEqual(zip.getFilePaths());
    expect(strFromU8(files['content.xml'])).toBe('<title>Señal</title>');
    expect(Array.from(files['content/resources/clip.mp4'])).toEqual(Array.from(media));
});

test('the empty project has no individual or listed assets', async () => {
    const assets = new MockAssetProvider();
    expect(await assets.getAsset('missing.mp4')).toBeNull();
    expect(await assets.getProjectAssets()).toEqual([]);
});
