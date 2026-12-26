import { rekeyReplayJournal, sealReplayJournal } from './replay-journal.js';
import { digestAnchorPrefix } from './temporal-anchors.js';

// character:<place in the list>:chat:<file> or group:<id>:chat:<file>
const CHAT_KEY = /^(?:character|group):[^:]+:chat:[^|]+/u;
const ANCHOR = /^(Digest-[0-9a-f]{8}-)(\d+)-(\d+)$/u;

const isObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

export function chatFileOf(chatKey) {
    return /^(?:character|group):[^:]+:chat:(.+)$/u.exec(String(chatKey || ''))?.[1] || '';
}

/**
 * Gives a memory another chat identifier, in every place that names the chat.
 * All moves go through here and the whole memory is walked: an identifier left
 * behind makes Chronicle parents, hand edits and observations look like they
 * belong to a different chat, and the next save or repair drops them.
 */
export function moveWorldToChatKey(world, from, to) {
    if (from !== to && world?.sources?.[to]) {
        throw new Error('This memory already contains a different source under this chat identifier.');
    }
    const former = new Set(formerChatKeys(world, from));
    if (from) former.add(from);
    former.delete(to);
    const anchors = new Set([...former].map(digestAnchorPrefix));
    for (const prefix of formerAnchors(world, from)) anchors.add(prefix);
    const anchor = digestAnchorPrefix(to);
    anchors.delete(anchor);
    if (!from || !former.size && !anchors.size) return structuredClone(world);

    const names = [...former], prefixes = [...anchors];
    const rename = text => {
        const name = names.find(name => text.startsWith(name) && (text.length === name.length || text[name.length] === '|'));
        if (name) return `${to}${text.slice(name.length)}`;
        const prefix = text.startsWith('Digest-') && prefixes.find(prefix => text.startsWith(prefix));
        return prefix ? `${anchor}${text.slice(prefix.length)}` : text;
    };
    const { replayJournal, ...memory } = world;
    const moved = renamed(memory, rename);
    if (replayJournal?.length) {
        moved.replayJournal = sealReplayJournal(rekeyReplayJournal({ ...moved, replayJournal }, value => renamed(value, rename)));
    }
    return moved;
}

/** Whether a move by an older version left identifiers behind in this memory. */
export function hasFormerChatKeys(world, chatKey) {
    return formerChatKeys(world, chatKey).length > 0 || formerAnchors(world, chatKey).length > 0;
}

// Memory belongs to one conversation, so any other identifier in it is one this
// chat had before. That does not hold while two chats share a memory. In a
// continuation, reviewed edits may still name the chat it continues from.
function formerChatKeys(world, chatKey) {
    if (!chatKey || Object.keys(world?.sources || {}).some(key => key !== chatKey)) return [];
    const found = new Set();
    const visit = value => {
        if (typeof value === 'string') {
            const key = CHAT_KEY.exec(value)?.[0];
            if (key && key !== chatKey) found.add(key);
        } else if (Array.isArray(value)) value.forEach(visit);
        else if (isObject(value)) {
            for (const [key, item] of Object.entries(value)) {
                if (world.continuation && (key === 'beforeSelector' || key === 'manualEdit')) continue;
                visit(key);
                visit(item);
            }
        }
    };
    // Stored results are what the model returned; the history follows the rest.
    for (const [key, value] of Object.entries(world || {})) {
        if (key === 'extractions') for (const item of value || []) visit(item?.chatKey);
        else if (key !== 'replayJournal') visit(value);
    }
    return [...found];
}

// A Digest names its own anchor, which tells which identifier it was made under
// even when nothing else in the memory remembers that one.
function formerAnchors(world, chatKey) {
    const current = digestAnchorPrefix(chatKey), found = new Set();
    for (const capsule of world?.capsules || []) {
        if (capsule?.chatKey !== chatKey) continue;
        const [, prefix, from, to] = ANCHOR.exec(capsule.temporal?.anchorId) || [];
        if (prefix && prefix !== current && Number(from) === Number(capsule.from) && Number(to) === Number(capsule.to)) found.add(prefix);
    }
    return [...found];
}

function renamed(value, rename) {
    if (typeof value === 'string') return rename(value);
    if (Array.isArray(value)) return value.map(item => renamed(item, rename));
    if (!isObject(value)) return value;
    const entries = new Map();
    for (const [key, item] of Object.entries(value)) {
        const name = rename(key), next = renamed(item, rename), other = entries.get(name);
        // Two identifiers of one chat can meet in one place. For the reach of an
        // edit the later message counts, otherwise what the current one says.
        if (!entries.has(name) || name === key && typeof next !== 'number') entries.set(name, next);
        else if (typeof next === 'number' && typeof other === 'number') entries.set(name, Math.max(other, next));
    }
    return Object.fromEntries(entries);
}
