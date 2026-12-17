import type { MediaSlot } from '../protocol/messages';

/**
 * Only the trusted iframe determines the clip. The content can position an approved
 * player inside it, never on a toolbar or the rest of the host page.
 */
export function inlinePlayer(frame: HTMLIFrameElement, slot: MediaSlot) {
    const parent = frame.parentElement;
    const win = frame.ownerDocument.defaultView;
    if (!parent || !win?.ResizeObserver) return;
    const position = parent.style.position;
    const needsPosition = win.getComputedStyle(parent).position === 'static';
    if (needsPosition) parent.style.position = 'relative';

    const clip = frame.ownerDocument.createElement('div');
    clip.className = 'exe-media-clip';
    clip.style.cssText =
        'position:absolute;overflow:clip;contain:paint;pointer-events:none;background:transparent!important';
    const mount = frame.ownerDocument.createElement('div');
    mount.className = 'exe-media-inline';
    mount.style.cssText = 'position:absolute;overflow:hidden;pointer-events:auto;background:#111;color:white';
    clip.appendChild(mount);
    parent.appendChild(clip);

    function fit() {
        Object.assign(clip.style, {
            left: `${frame.offsetLeft + frame.clientLeft}px`,
            top: `${frame.offsetTop + frame.clientTop}px`,
            width: `${frame.clientWidth}px`,
            height: `${frame.clientHeight}px`,
        });
    }
    function place({ left, top, width, height }: MediaSlot) {
        // A host stylesheet can paint the clip itself. Only the video may cover the lesson.
        clip.style.clipPath = `xywh(${left}px ${top}px ${width}px ${height}px)`;
        Object.assign(mount.style, { left: `${left}px`, top: `${top}px`, width: `${width}px`, height: `${height}px` });
    }
    fit();
    place(slot);
    const resize = new win.ResizeObserver(fit);
    resize.observe(frame);
    resize.observe(parent);

    return {
        mount,
        place,
        remove() {
            resize.disconnect();
            clip.remove();
            if (needsPosition) parent.style.position = position;
        },
    };
}
