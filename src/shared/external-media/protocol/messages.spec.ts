import { describe, expect, it } from 'bun:test';
import {
    INLINE_SLOT,
    INLINE_SLOT_V2,
    MAX_HOLES,
    MEDIA_COMMANDS,
    MEDIA_EVENTS,
    MEDIA_TYPE,
    PROTOCOL_VERSION,
    isMediaCommand,
    isMediaEvent,
} from './messages';

describe('protocol vocabulary', () => {
    it('keeps the wire namespace the shipped runtimes already use', () => {
        // Changing the string breaks every deployed package silently, so it is pinned
        // here rather than left to a refactor.
        expect(MEDIA_TYPE).toBe('exe-media');
        expect(PROTOCOL_VERSION).toBe(1);
    });

    /** The panel for a question remains separate from the activity. */
    it('has no command to hide or show what the host is showing', () => {
        expect(MEDIA_COMMANDS).not.toContain('hide');
        expect(MEDIA_COMMANDS).not.toContain('show');
    });

    /**
     * What a host advertises is what a content document decides by, and a host that is
     * already deployed advertises the first name only: neither string may change.
     */
    it('names the second generation of the inline surface apart from the first', () => {
        expect(INLINE_SLOT).toBe('inline-slot-v1');
        expect(INLINE_SLOT_V2).toBe('inline-slot-v2');
        expect(MAX_HOLES).toBe(8);
    });

    it('has a command for another video in the player that is already there', () => {
        expect(MEDIA_COMMANDS).toContain('load');
        expect(isMediaCommand('load')).toBe(true);
        expect(isMediaEvent('load')).toBe(false);
    });

    it('publishes closed command and event enums', () => {
        expect(MEDIA_COMMANDS).toContain('play');
        expect(MEDIA_COMMANDS).toContain('seek');
        expect(MEDIA_EVENTS).toContain('timeupdate');
        expect(new Set(MEDIA_COMMANDS).size).toBe(MEDIA_COMMANDS.length);
        expect(new Set(MEDIA_EVENTS).size).toBe(MEDIA_EVENTS.length);
    });
});

describe('type guards', () => {
    it('accepts only members of its own enum', () => {
        expect(isMediaCommand('seek')).toBe(true);
        expect(isMediaCommand('ready')).toBe(false);
        expect(isMediaEvent('ready')).toBe(true);
        expect(isMediaEvent('seek')).toBe(false);
    });

    it('rejects non-strings rather than coercing them', () => {
        for (const guard of [isMediaCommand, isMediaEvent]) {
            expect(guard(undefined)).toBe(false);
            expect(guard(null)).toBe(false);
            expect(guard(1)).toBe(false);
            expect(guard({})).toBe(false);
            // Inherited Object members must not be mistaken for enum members.
            expect(guard('toString')).toBe(false);
            expect(guard('constructor')).toBe(false);
        }
    });
});
