/**
 * A video provider that does exactly what a test tells it to.
 *
 * The opaque-player lanes replace one thing only: the provider. YouTube's player page is
 * answered by a script that speaks the same widget wire protocol — it acknowledges the
 * handshake, records every command it is sent, and reports the time and state the test
 * dictates. That is what lets a test put the clock at 4.8 and then at 5.2, refuse a
 * resume, or stay silent, and get the same answer on every run and in every engine.
 */
import { expect, type Frame, type Page } from '@playwright/test';

const PROVIDER_HOSTS =
    /(^|\.)(youtube\.com|youtube-nocookie\.com|ytimg\.com|googlevideo\.com|vimeo\.com|vimeocdn\.com)$/;

/**
 * The stand-in for the provider's player page.
 *
 * It answers the handshake, records every command it is sent, and otherwise reports only
 * what the test asks it to. `stubborn` models a browser that will not start media on a
 * script's say-so: play commands are recorded and ignored. Like the real player, it
 * reports an error only to a page that asked to hear about errors.
 */
export const SCRIPTED_PLAYER = `<!doctype html><meta charset="utf-8"><title>Scripted player</title>
<body style="margin:0;background:#123;color:#fff;font:16px sans-serif">scripted player
<button id="fullscreen" type="button">Full screen</button>
<script>
(() => {
    const params = new URLSearchParams(location.search);
    const commands = [];
    const subscribed = new Set();
    let stubborn = false;
    const send = payload => parent.postMessage(JSON.stringify({ id: 1, channel: 'widget', ...payload }), '*');
    const report = info => send({ event: 'infoDelivery', info });
    addEventListener('message', event => {
        let data;
        try { data = JSON.parse(event.data); } catch { return; }
        if (data.event === 'listening') {
            send({ event: 'onReady' });
            return;
        }
        if (data.event !== 'command') return;
        if (data.func === 'addEventListener') {
            subscribed.add(data.args && data.args[0]);
            return;
        }
        commands.push(data.func);
        if (data.func === 'pauseVideo') report({ playerState: 2 });
        if (data.func === 'playVideo' && !stubborn) report({ playerState: 1 });
    });
    // The provider's own fullscreen button: it covers the whole screen with this frame.
    document.getElementById('fullscreen').addEventListener('click', () => {
        const root = document.documentElement;
        (root.requestFullscreen || root.webkitRequestFullscreen).call(root);
    });
    window.__player = {
        commands,
        report,
        autoplay: params.get('autoplay'),
        start: params.get('start'),
        refusePlay(value) { stubborn = value; },
        fail(code) { if (subscribed.has('onError')) send({ event: 'onError', info: code }); },
    };
})();
</script>`;

export interface ProviderHarness {
    /** Every request that left for a provider's domain. */
    providerRequests: string[];
    /** Every provider document that was ever loaded into a frame. */
    playerLoads: string[];
}

/** Answer the provider with the scripted player, and keep count of what was asked of it. */
export async function installProvider(page: Page): Promise<ProviderHarness> {
    const harness: ProviderHarness = { providerRequests: [], playerLoads: [] };
    page.on('request', request => {
        if (PROVIDER_HOSTS.test(new URL(request.url()).hostname)) harness.providerRequests.push(request.url());
    });
    await page.route('https://www.youtube-nocookie.com/embed/**', route => {
        harness.playerLoads.push(route.request().url());
        return route.fulfill({ contentType: 'text/html; charset=utf-8', body: SCRIPTED_PLAYER });
    });
    return harness;
}

/** The one player frame the host is showing; fails if there is not exactly one. */
export async function scriptedPlayerFrame(page: Page, selector: string): Promise<Frame> {
    await expect(page.locator(selector)).toHaveCount(1);
    const handle = await page.locator(selector).elementHandle();
    const frame = await handle?.contentFrame();
    if (!frame) throw new Error('the player frame has no document');
    await frame.waitForFunction(() => '__player' in window);
    return frame;
}

interface ScriptedPlayer {
    commands: string[];
    report(info: Record<string, number>): void;
    autoplay: string | null;
    start: string | null;
    refusePlay(value: boolean): void;
    fail(code: number): void;
}

export const report = (frame: Frame, info: Record<string, number>) =>
    frame.evaluate(payload => (window as never as { __player: ScriptedPlayer }).__player.report(payload), info);
export const commandsOf = (frame: Frame) =>
    frame.evaluate(() => (window as never as { __player: ScriptedPlayer }).__player.commands.slice());

/** The provider's own error, as its player reports one (150: the owner does not allow embedding). */
export const failWith = (frame: Frame, code: number) =>
    frame.evaluate(value => (window as never as { __player: ScriptedPlayer }).__player.fail(value), code);

export const refusePlay = (frame: Frame, value: boolean) =>
    frame.evaluate(refuse => (window as never as { __player: ScriptedPlayer }).__player.refusePlay(refuse), value);
