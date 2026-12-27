import { chatFileOf } from '../../extension/chat-key.js';
import { mergeExtraction } from '../../extension/memory-model.js';
import { collectFingerprintMessages, fingerprintMessage } from '../../extension/message-digest.js';

// Plain data for tests about memories and the chats they were made from. It
// does nothing on its own: a test states what there is, not how it came to that.

/** A conversation, continued from `before` if there is one. */
export function conversation(count, topic, before = []) {
    return [...before, ...Array.from({ length: count }, (_, number) => {
        const at = before.length + number;
        return { name: at % 2 ? 'You' : 'Nira', is_user: at % 2 === 1, mes: `${topic}, line ${at}.` };
    })];
}

const lists = [
    'entities', 'facts', 'states', 'relationships', 'events', 'capsules', 'arcs', 'eras', 'chronicle', 'extractions', 'threads',
    'backgrounds', 'corrections',
];

/** A memory with one Digest for every four of these messages. */
export function memoryOf(id, name, chatKey, chat, digests = Math.floor(chat.length / 4)) {
    const world = { schemaVersion: 12, id, name, scene: null, sources: {}, ...Object.fromEntries(lists.map(key => [key, []])) };
    const messages = collectFingerprintMessages(chat);
    for (let from = 0; from < digests * 4; from += 4) {
        const part = messages.slice(from, from + 4), [{ text }] = part;
        mergeExtraction(world, {
            chronicleEntry: `${text} It went on.`, sceneCapsule: {
                title: text, opening: text, beats: ['It went on.'], closing: 'Night fell.',
            },
            facts: [{ subject: text, predicate: 'was', value: `said: ${text}`, category: 'event', importance: 3, persistence: 'persistent' }],
        }, {
            chatKey, from, to: from + 3,
            messageFingerprints: part.map(message => ({ index: message.index, fingerprint: fingerprintMessage(message) })),
        });
    }
    return { ...world, revision: digests, updatedAt: '2026-06-01T00:00:00.000Z' };
}

const failure = (message, status) => Object.assign(new Error(message), { status });

/**
 * Continuity's own storage with these memories. `log` has what was changed.
 * Before each request, and before its answer, `during` can do something else.
 */
export function storageOf(...worlds) {
    const stored = new Map(worlds.map(world => [world.id, structuredClone(world)])), log = [], requests = { made: 0, during: null };
    const read = id => stored.get(id) || (() => { throw failure('World not found', 404); })();
    const write = (what, world, revision) => {
        stored.set(world.id, { ...structuredClone(world), revision });
        log.push(`${what} ${world.id}`);
        return { world: stored.get(world.id) };
    };
    const api = {
        getWorld: id => ({ world: read(id) }),
        saveWorld: world => {
            if (read(world.id).revision !== world.revision) throw failure('Revision conflict', 409);
            return write('save', world, world.revision + 1);
        },
        importWorld: world => stored.has(world.id) ? { existing: true, world: read(world.id) } : write('import', {
            ...world, id: world.id || `copy-${stored.size}`,
        }, 0),
        deleteWorld: id => {
            read(id);
            stored.delete(id);
            log.push(`delete ${id}`);
        },
    };
    for (const [name, request] of Object.entries(api)) api[name] = async (...args) => {
        const number = ++requests.made;
        await requests.during?.(number, false);
        const answer = structuredClone(request(...args));
        await requests.during?.(number, true);
        return answer;
    };
    return { api, stored, log, requests };
}

/**
 * What the functions in chat-bindings.js decide from. `chats` has every chat
 * that exists under its present identifier: its messages, the copy of a memory
 * in its file, and the chat it was branched from. `null` stands for one that
 * cannot be told anything about, and `unlisted` for memories that the list of
 * the storage lacks. The request with the number `failing` gets no answer, or
 * an `empty` one.
 */
export function situation({
    key: chatKey, characters, chats, links = {}, memories = [], unlisted = [], deleted = [], copies = true, failing = 0, empty = false,
}) {
    const requests = { made: 0 };
    const asked = async (answer, without) => ++requests.made === failing ? without() : answer();
    const unavailable = () => {
        if (empty) return {};
        throw failure('Not available', 503);
    };
    const nameAt = key => characters[/^character:(\d+):/u.exec(key)?.[1]] || '';
    const copyOf = key => copies && chats[key]?.copy || null;
    const { chat = [], parent, metadata } = chats[chatKey] || {};
    const context = {
        characters: characters.map(name => ({ name, avatar: `${name}.png` })), name2: nameAt(chatKey), chatId: chatFileOf(chatKey), chat,
        chatMetadata: {
            ...parent && { main_chat: parent }, ...copyOf(chatKey) && { continuityMemory: { world: copyOf(chatKey) } }, ...metadata,
        },
    };
    return {
        context, chatKey, requests, settings: { embedMemoryInChat: copies, chatWorlds: { ...links }, deletedWorldIds: deleted },
        api: {
            listWorlds: () => asked(() => ({ worlds: memories.filter(({ id }) => !unlisted.includes(id)).map(
                ({ id, name, corrupt, extractions }) => ({ id, name, corrupt, counts: { retryableDigest: extractions.length } }),
            ) }), unavailable),
            getWorld: id => asked(() => {
                const world = memories.find(memory => memory.id === id);
                if (!world) throw failure('World not found', 404);
                if (world.corrupt || world.unreadable) return unavailable();
                return { world: structuredClone(world) };
            }, unavailable),
        },
        // The interface of createChatLookup. What SillyTavern's answers mean is
        // covered in chat-lookup.test.js.
        lookup: {
            exists: key => asked(() => chats[key] === null ? null : key in chats, () => null),
            chat: key => asked(() => chats[key] ? {
                messages: collectFingerprintMessages(chats[key].chat), memory: copyOf(key), name: nameAt(key), stored: true,
            } : null, () => null),
            named: (file, among = () => true) => asked(() => {
                const keys = Object.keys(chats).filter(key => nameAt(key) && chatFileOf(key) === file
                    && among({ name: nameAt(key) }, Number(/\d+/u.exec(key)[0])));
                return { keys: keys.filter(key => chats[key]), complete: keys.every(key => chats[key]) };
            }, () => ({ keys: [], complete: false })),
        },
    };
}

/**
 * Makes a decision, and again with each request that it makes unanswered, or
 * answered with nothing, in turn. `careful` then says whether the outcome is
 * one that harms no memory.
 */
export async function decided(decide, options, careful) {
    const complete = situation(options), decision = await decide(complete);
    for (let number = 2; number <= 2 * complete.requests.made + 1; number++) {
        const failing = number >> 1, empty = Boolean(number % 2);
        let other;
        try { other = await decide(situation({ ...options, failing, empty })); }
        catch { continue; }
        const shown = JSON.stringify(other)?.slice(0, 200);
        if (!careful(other, decision)) throw new Error(`Without an answer to request ${failing} the decision becomes ${shown}.`);
    }
    return decision;
}
