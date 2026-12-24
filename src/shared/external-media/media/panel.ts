/**
 * Non-modal host player. A video fills the place the content gave it, whether the learner
 * started it or an iDevice drives it. Without such a place it is in a separate panel, so
 * that an iDevice's questions remain visible.
 *
 * Inline playback uses the provider's controls, unless the content asked for the picture
 * alone. The separate panel owns two controls:
 *
 *  - a close button;
 *  - a Play button that appears ONLY when a resume was asked for and did not happen. A
 *    browser may refuse to start media on a script's request alone; a click on this page
 *    is the gesture it wants, and it comes with a visible reason for the pause.
 *
 * Inline, the Play button is all there is of the two, as a picture over the player.
 *
 * Every visible string is translated by the caller's function. Nothing user-facing is
 * baked in here.
 */

import type { MediaPlacement, MediaSlot } from '../protocol/messages';
import { inlinePlayer } from './inline-player';

export interface PanelElement {
    className: string;
    textContent: string;
    hidden?: boolean;
    style?: Record<string, string>;
    setAttribute(name: string, value: string): void;
    removeAttribute?(name: string): void;
    addEventListener(type: string, listener: (event?: unknown) => void): void;
    appendChild(node: unknown): void;
    remove?(): void;
    focus?(options?: FocusOptions): void;
}

export interface MediaPanelOptions {
    doc: { createElement(tag: string): PanelElement; body?: PanelElement | null };
    /** The host's own container beside the content frame. Without one, a box floats in a corner. */
    mount?: PanelElement | null;
    inlineFrame?: HTMLIFrameElement;
    slot?: MediaSlot;
    /** Inline and unseen, until the content says where: for a player that has no place yet. */
    hidden?: boolean;
    /**
     * The same thing on a page of its own. Offered from here because a tab opened from
     * inside the content inherits the content's sandbox, and a provider's page does not
     * load in one; a tab opened from this page is an ordinary tab.
     */
    link?: string | null;
    /** Said in place of a player, when there is nothing this page will show: no body is mounted. */
    message?: string;
    /** What gets focus back when the learner closes the panel: the content frame. */
    returnFocus?: { focus?(): void } | null;
    /** The caller's i18n function; every visible string passes through it. */
    translate(key: string): string;
    /** Called once, when the learner dismisses the panel. */
    onClose(): void;
}

export interface MediaPanel {
    /** Where the player is mounted. */
    body(): PanelElement;
    /** True when the player is in the content's own place, and not in a panel beside it. */
    readonly inline: boolean;
    place?(placement: MediaPlacement): void;
    showFallback(visible: boolean): void;
    /** The page the link leads to, for a player that was given another video. */
    relink(href: string): void;
    /** Move focus to the panel, for a learner who asked for something that opened elsewhere. */
    focus(): void;
    /** Dismiss for good. Idempotent; reports at most once. */
    close(): void;
    isClosed(): boolean;
    /** Show the Play control; `resume` runs on the learner's click. */
    offerPlay(resume: () => void): void;
    withdrawPlay(): void;
}

/** Set on the mount while a player is open, so the host page can lay itself out. */
export const PANEL_OPEN_ATTR = 'data-exe-media-open';

/**
 * The box used when the host gave no container. Inline, because a host that gave no
 * container gave no stylesheet either; a host that wants it elsewhere passes a mount.
 */
const FLOAT_STYLE = {
    position: 'fixed',
    right: '1rem',
    bottom: '1rem',
    width: 'min(30rem, calc(100vw - 2rem))',
    zIndex: '2147483000',
    background: '#111',
    color: '#fff',
    boxShadow: '0 0.25rem 1.5rem rgba(0, 0, 0, 0.4)',
};

export function createMediaPanel(options: MediaPanelOptions): MediaPanel {
    const { doc, translate, onClose, returnFocus } = options;
    let closed = false;
    let resumeHandler: (() => void) | null = null;

    const inline =
        options.inlineFrame && (options.slot || options.hidden)
            ? inlinePlayer(options.inlineFrame, { slot: options.slot, hidden: options.hidden })
            : undefined;
    let float: PanelElement | null = null;
    if (!inline && !options.mount) {
        float = doc.createElement('div');
        float.className = 'exe-media-float';
        if (float.style) Object.assign(float.style, FLOAT_STYLE);
        // A host can put the frame wrapper into fullscreen, hiding other body children.
        const wrapper = options.inlineFrame?.parentElement as unknown as PanelElement | undefined;
        (wrapper ?? doc.body)?.appendChild(float);
    }
    const mount = (inline?.mount as unknown as PanelElement) ?? options.mount ?? (float as PanelElement);

    const panel = doc.createElement('section');
    panel.className = 'exe-media-panel';
    // A landmark with a name, so a screen-reader user can find the video that is no
    // longer where the activity that controls it is.
    panel.setAttribute('role', 'region');
    panel.setAttribute('aria-label', translate('Video player'));
    // Focusable by script, not a tab stop: it is a place, and its controls are the stops.
    panel.setAttribute('tabindex', '-1');

    const bar = doc.createElement('div');
    bar.className = 'exe-media-panel__bar';

    const status = doc.createElement('span');
    status.className = 'exe-media-panel__status';
    // Announced when the Play control appears: the reason arrives with the remedy.
    status.setAttribute('role', 'status');

    const playButton = doc.createElement('button');
    playButton.setAttribute('type', 'button');
    playButton.className = 'exe-media-panel__play';
    playButton.textContent = translate('Play video');
    playButton.hidden = true;

    const closeButton = doc.createElement('button');
    closeButton.setAttribute('type', 'button');
    closeButton.className = 'exe-media-panel__close';
    closeButton.setAttribute('aria-label', translate('Close video'));
    closeButton.textContent = translate('Close');

    const body = doc.createElement('div');
    body.className = 'exe-media-panel__body';
    // The one piece of layout that cannot be left to the host: without a ratio the frame
    // inside collapses to its default 150px, whatever stylesheet the page has.
    if (body.style) Object.assign(body.style, { aspectRatio: '16 / 9', width: '100%' });
    // In the element that is announced, so it is heard as well as seen.
    if (options.message) status.textContent = options.message;

    if (inline) {
        // A picture, named for a screen reader: most hosts pass no words of their own, and
        // these would be in the middle of a lesson in another language.
        playButton.textContent = '\u25B6\uFE0E';
        playButton.setAttribute('aria-label', translate('Play video'));
        if (playButton.style) {
            Object.assign(playButton.style, {
                width: '100%',
                height: '100%',
                padding: '0',
                border: '2px solid #fff',
                borderRadius: '50%',
                background: 'rgba(0, 0, 0, 0.7)',
                color: '#fff',
                font: '20px/1 sans-serif',
                cursor: 'pointer',
            });
        }
        (inline.controls as unknown as PanelElement).appendChild(playButton);
    } else {
        bar.appendChild(status);
        bar.appendChild(playButton);
    }
    let link: PanelElement | null = null;
    if (options.link) {
        link = doc.createElement('a');
        link.className = 'exe-media-panel__link';
        link.setAttribute('href', options.link);
        link.setAttribute('target', '_blank');
        link.setAttribute('rel', 'noopener noreferrer');
        link.textContent = translate('Open in a new window');
        // The floating box brings its own colours; a host's container has the host's.
        if ((float || inline) && link.style) link.style.color = 'inherit';
        bar.appendChild(link);
    }
    bar.appendChild(closeButton);
    if (!inline) panel.appendChild(bar);
    if (!options.message) panel.appendChild(body);

    if (inline && panel.style && bar.style && body.style) {
        Object.assign(panel.style, { display: 'flex', flexDirection: 'column', height: '100%' });
        Object.assign(bar.style, {
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'flex-end',
            gap: '8px',
            flex: '0 0 36px',
            padding: '0 8px',
            font: '13px/1.3 system-ui, sans-serif',
            // Its own, and not the mount's: that ignores the pointer while the content has
            // a see-through layer over the player.
            pointerEvents: 'auto',
        });
        if (closeButton.style) Object.assign(closeButton.style, { font: 'inherit', cursor: 'pointer' });
        Object.assign(body.style, { flex: '1 1 0', minHeight: '0', overflow: 'hidden' });
    }

    function withdrawPlay(): void {
        resumeHandler = null;
        playButton.hidden = true;
        status.textContent = '';
        inline?.offer(false);
    }

    function requestClose(): void {
        if (closed) return;
        closed = true;
        withdrawPlay();
        panel.remove?.();
        mount.removeAttribute?.(PANEL_OPEN_ATTR);
        float?.remove?.();
        inline?.remove();
        onClose();
    }

    /** The learner's own close: what they were using is gone, so they go back to the content. */
    function dismiss(): void {
        if (closed) return;
        requestClose();
        returnFocus?.focus?.();
    }

    closeButton.addEventListener('click', dismiss);
    // Only a key pressed INSIDE the panel: Escape anywhere else on the page is not about it.
    panel.addEventListener('keydown', event => {
        const key = event as KeyboardEvent;
        if (key.key !== 'Escape') return;
        key.stopPropagation();
        dismiss();
    });
    playButton.addEventListener('click', event => {
        // Inline it is a control of this page where the content chose to have it. It does one
        // thing, and for the learner's own click.
        if (inline && !(event as Event | undefined)?.isTrusted) return;
        const resume = resumeHandler;
        withdrawPlay();
        resume?.();
    });

    mount.setAttribute(PANEL_OPEN_ATTR, 'true');
    mount.appendChild(panel);

    return {
        body: () => body,
        inline: !!inline,
        place: inline?.place,
        relink: href => link?.setAttribute('href', href),
        showFallback(visible) {
            if (!inline || closed) return;
            if (visible) panel.appendChild(bar);
            else bar.remove?.();
        },
        focus: () => panel.focus?.({ preventScroll: !!inline }),
        close: requestClose,
        isClosed: () => closed,
        offerPlay(resume) {
            if (closed) return;
            resumeHandler = resume;
            status.textContent = translate('The browser paused the video. Press Play to continue.');
            playButton.hidden = false;
            inline?.offer(true);
        },
        withdrawPlay,
    };
}
