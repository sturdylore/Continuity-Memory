import { chatFileOf } from './chat-key.js';
import { collectFingerprintMessages, fingerprintMessage } from './message-digest.js?v=0.15.0-testing.30';

// Chats can open with the same greeting and the same first line. Only a longer
// run of equal messages shows that a memory was built from a chat.
export const PROOF = 3;
// Browsers send six requests at a time. SillyTavern needs some of them.
const PARALLEL_READS = 4;

// Marks a binding whose memory belongs to a chat with this name, while it is not
// known where in the list its character is. Older versions leave these alone.
const UNKNOWN_PLACE = 'character:moved';

export const atUnknownPlace = key => key.startsWith(UNKNOWN_PLACE);

export function unknownPlace(links, file) {
    let key = `${UNKNOWN_PLACE}:chat:${file}`;
    for (let number = 2; links[key]; number++) key = `${UNKNOWN_PLACE}-${number}:chat:${file}`;
    return key;
}

// Hidden messages are no longer part of the story, but still tell whose it is.
const allMessages = chat => collectFingerprintMessages((chat || []).map(message => message?.is_system ? { ...message, is_system: false } : message));

/** What the open chat shows about its memory, in the form that `lookup.chat` returns. */
export function openChat(context) {
    return {
        messages: allMessages(context.chat),
        memory: context.chatMetadata?.continuityMemory?.world || null,
        name: context.name2,
    };
}

/**
 * Whether a memory was built from this message. SillyTavern can also give a
 * renamed character its new name in the chats it already has; the title of its
 * memory still tells the one from before.
 */
function isBuiltFrom(world, message, fingerprint) {
    if (fingerprintMessage(message) === fingerprint) return true;
    const name = message.isUser ? '' : String(world.name || '').split(' · ')[0];
    return Boolean(name) && name !== message.name && fingerprintMessage({ ...message, name }) === fingerprint;
}

/**
 * How much of what a memory was built from is in these messages. Can stop once
 * that is clear. `rejoins` means that they agree again after a difference, as
 * they do when messages were changed, but not once two chats have parted.
 */
export function sharedHistory(world, messages, enough = Infinity) {
    const current = new Map((messages || []).map(message => [Number(message.index), message]));
    let best = { processed: 0, matched: 0, complete: false, related: false, rejoins: false };
    for (const source of Object.values(world?.sources || {})) {
        const stored = source?.processedMessages || [], matches = [];
        let change = Infinity;
        for (const item of stored) {
            const index = Number(item?.index), message = current.get(index);
            if (!message) continue;
            if (!isBuiltFrom(world, message, item.fingerprint)) change = Math.min(change, index);
            else if (matches.push(index) >= enough) break;
        }
        const matched = matches.length;
        if (!stored.length || matched < best.matched && best.processed) continue;
        const complete = matched === stored.length;
        best = { processed: stored.length, matched, complete, related: complete || matched >= PROOF, rejoins: matches.filter(index => index > change).length >= PROOF };
    }
    return best;
}

/** Whether `other` was built from a message that this chat has, and `world` from a different one in its place. */
export function contradicts(world, other, messages) {
    const current = new Map(messages.map(message => [Number(message.index), message]));
    const [own, theirs] = [world, other].map(memory => {
        const fits = new Map();
        for (const source of Object.values(memory?.sources || {})) for (const { index, fingerprint } of source?.processedMessages || []) {
            const place = Number(index), message = current.get(place);
            if (message) fits.set(place, fits.get(place) || isBuiltFrom(memory, message, fingerprint));
        }
        return fits;
    });
    return [...own].some(([index, fits]) => !fits && theirs.get(index));
}

/** The number of Digests that were made from these messages. */
export function fittingDigests(world, messages) {
    const current = new Map(messages.map(message => [Number(message.index), message]));
    return (world.extractions || []).filter(({ messageFingerprints: parts }) => parts?.length && parts.every(({ index, fingerprint }) => {
        const message = current.get(Number(index));
        return message && isBuiltFrom(world, message, fingerprint);
    })).length;
}

export const sharesHistory = (world, messages) => sharedHistory(world, messages, PROOF).related;
export const hasHistory = world => Object.values(world?.sources || {}).some(source => source?.processedMessages?.length);
export const isNamedAfter = (world, name) => Boolean(name) && String(world?.name || '').startsWith(`${name} · `);
export const isNamedAfterAny = (world, { characters }) => (characters || []).some(character => isNamedAfter(world, character?.name));

/**
 * How strongly a chat can claim a memory: the number of its messages that the
 * memory was built from, 0 if only a name or the copy in the chat file suggests
 * it, or -1. Deleting the first message of a chat renumbers all others, and then
 * its own memory does not match either.
 */
export function claim(world, { messages, memory, name }) {
    const { related, matched } = sharedHistory(world, messages);
    if (related) return matched;
    return !hasHistory(world) || memory?.id === world.id || isNamedAfter(world, name) ? 0 : -1;
}

/**
 * A binding names a chat by its character's place in the list, and places
 * change when characters are added or removed. Only SillyTavern knows which
 * chats exist and what is in them, so this asks it.
 *
 * `null` always means that the question could not be answered. Callers must
 * then treat the chat as existing and leave its memory alone. An answer that
 * does not look like SillyTavern's today is no answer either: another version
 * can send something else, and that must not make every chat look deleted.
 */
export function createChatLookup(context, fetchFn = (...args) => fetch(...args)) {
    const lists = new Map(), chats = new Map();
    const once = (cache, key, read) => {
        if (!cache.has(key)) cache.set(key, read().catch(() => null));
        return cache.get(key);
    };
    const post = async (url, body) => {
        const response = await fetchFn(url, {
            method: 'POST', cache: 'no-cache', headers: context.getRequestHeaders(), body: JSON.stringify(body),
        });
        return { status: response.status, body: response.ok ? await response.json() : null };
    };
    const isName = value => typeof value === 'string' && value.length > 0;
    // Some file systems change the case or the accents of a name.
    const comparable = file => String(file ?? '').replace(/\.jsonl$/iu, '').normalize('NFC').toLocaleLowerCase();

    const filesOf = character => once(lists, character.avatar, async () => {
        const { body } = await post('/api/characters/chats', { avatar_url: character.avatar, simple: true });
        if (Array.isArray(body)) return body.every(item => isName(item?.file_name)) ? new Set(body.map(item => comparable(item.file_name))) : null;
        // SillyTavern gives this answer both when reading fails and when there
        // is no chat folder: a character that never chatted, or was deleted.
        if (body?.error !== true) return null;
        if (character.chat_size === 0) return new Set();
        return (await post('/api/characters/get', { avatar_url: character.avatar })).status === 404 ? new Set() : null;
    });
    const characterAt = key => {
        const place = /^character:(\d+):chat:/u.exec(key)?.[1];
        return place === undefined ? undefined : context.characters?.[place] ?? null;
    };

    /** The messages of a stored chat, the memory in its file and its character's name. */
    const chat = key => once(chats, key, async () => {
        const file = chatFileOf(key), character = characterAt(key);
        if (!file || !character && !key.startsWith('group:')) return null;
        const { body } = await post(...(character
            ? ['/api/chats/get', { ch_name: character.name, file_name: file, avatar_url: character.avatar }]
            : ['/api/chats/group/get', { id: file }]));
        if (!Array.isArray(body)) return null;
        const header = body[0] && !Object.hasOwn(body[0], 'mes') ? body[0] : null, written = header ? body.slice(1) : body;
        if (written.length && !written.some(message => typeof message?.mes === 'string')) return null;
        return {
            messages: allMessages(written),
            memory: header?.chat_metadata?.continuityMemory?.world || null,
            name: character?.name || '',
            stored: body.length > 0,
        };
    });

    /** Whether a chat is stored under this binding: true, false or null. */
    const exists = async key => {
        const file = chatFileOf(key);
        if (!file) return null;
        // The file of a group chat has a name of its own, whatever its group.
        if (key.startsWith('group:')) return (await chat(key))?.stored ?? null;
        if (!context.characters?.length) return null;
        const character = characterAt(key);
        if (character === undefined) return atUnknownPlace(key) ? false : null;
        const files = character ? await filesOf(character) : new Set();
        return files && files.has(comparable(file));
    };

    /** Character chats with this name, wherever their characters are now. */
    const named = async (file, among = () => true) => {
        const characters = context.characters || [], keys = [];
        let complete = characters.length > 0, next = 0;
        await Promise.all(Array.from({ length: PARALLEL_READS }, async () => {
            while (next < characters.length) {
                const place = next++, character = characters[place];
                if (!character || !among(character, place)) continue;
                const files = await filesOf(character);
                if (!files) complete = false;
                else if (files.has(comparable(file))) keys.push(`character:${place}:chat:${file}`);
            }
        }));
        return { keys: keys.sort(), complete };
    };

    return { chat, exists, named };
}
