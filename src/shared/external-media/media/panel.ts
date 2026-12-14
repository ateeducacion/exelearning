/**
 * The one surface an external player is shown in: non-modal, beside the content.
 *
 * A dialog over the page is the wrong shape for a video the learner answers questions
 * ABOUT — the question lives in the content, and a modal one makes the content inert. So
 * the host gives a container of its own, next to the content frame, and the player is
 * mounted into it and stays there. A host with no such container gets a small box in a
 * corner of the page instead; same component, same controls. Either way there is no
 * geometry to report, nothing to hide and show around an interaction, and no player to
 * move when the page scrolls.
 *
 * It owns two controls, both the trusted page's own:
 *
 *  - a close button, which is the only way the surface goes away on the learner's side;
 *  - a Play button that appears ONLY when a resume was asked for and did not happen. A
 *    browser may refuse to start media on a script's request alone; a click on this page
 *    is the gesture it wants, and it comes with a visible reason for the pause.
 *
 * Every visible string is translated by the caller's function. Nothing user-facing is
 * baked in here.
 */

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
    focus?(): void;
}

export interface MediaPanelOptions {
    doc: { createElement(tag: string): PanelElement; body?: PanelElement | null };
    /** The host's own container beside the content frame. Without one, a box floats in a corner. */
    mount?: PanelElement | null;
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

    let float: PanelElement | null = null;
    if (!options.mount) {
        float = doc.createElement('div');
        float.className = 'exe-media-float';
        if (float.style) Object.assign(float.style, FLOAT_STYLE);
        doc.body?.appendChild(float);
    }
    const mount = options.mount ?? (float as PanelElement);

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

    bar.appendChild(status);
    bar.appendChild(playButton);
    if (options.link) {
        const link = doc.createElement('a');
        link.className = 'exe-media-panel__link';
        link.setAttribute('href', options.link);
        link.setAttribute('target', '_blank');
        link.setAttribute('rel', 'noopener noreferrer');
        link.textContent = translate('Open in a new window');
        // The floating box brings its own colours; a host's container has the host's.
        if (float && link.style) link.style.color = 'inherit';
        bar.appendChild(link);
    }
    bar.appendChild(closeButton);
    panel.appendChild(bar);
    if (!options.message) panel.appendChild(body);

    function withdrawPlay(): void {
        resumeHandler = null;
        playButton.hidden = true;
        status.textContent = '';
    }

    function requestClose(): void {
        if (closed) return;
        closed = true;
        withdrawPlay();
        panel.remove?.();
        mount.removeAttribute?.(PANEL_OPEN_ATTR);
        float?.remove?.();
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
        if ((event as { key?: string } | undefined)?.key === 'Escape') dismiss();
    });
    playButton.addEventListener('click', () => {
        const resume = resumeHandler;
        withdrawPlay();
        resume?.();
    });

    mount.setAttribute(PANEL_OPEN_ATTR, 'true');
    mount.appendChild(panel);

    return {
        body: () => body,
        focus: () => panel.focus?.(),
        close: requestClose,
        isClosed: () => closed,
        offerPlay(resume) {
            if (closed) return;
            resumeHandler = resume;
            status.textContent = translate('The browser paused the video. Press Play to continue.');
            playButton.hidden = false;
        },
        withdrawPlay,
    };
}
