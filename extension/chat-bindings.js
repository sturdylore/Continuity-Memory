import { readAttachmentHistory } from './attachment-history.js';
import { chatFileOf, hasFormerChatKeys } from './chat-key.js';
import {
    atUnknownPlace, claim, contradicts, fittingDigests, hasHistory, isNamedAfter, isNamedAfterAny, openChat, PROOF, sharedHistory, sharesHistory, unknownPlace,
} from './chat-lookup.js';

// A chat is bound to its memory under `character:<place>:chat:<file>`. Places
// pass from one character to another while old bindings stay behind, so a
// binding alone never shows whose memory it leads to. These functions decide by
// content. Where they cannot decide, nothing is deleted, overwritten or moved.
//
// Most of them take the same situation: { context, chatKey, settings, api, lookup }.

const linked = (links, id) => Object.keys(links).filter(key => links[key] === id);
const parentKeyOf = ({ context, chatKey }) => {
    const parent = String(context.chatMetadata?.main_chat || '').trim();
    return parent && `${chatKey.slice(0, chatKey.indexOf(':chat:'))}:chat:${parent}`;
};
const any = async (items, test) => {
    for (const item of items) if (await test(item)) return true;
    return false;
};
const notKnown = () => new Error('SillyTavern did not say which chats there are.');
// A memory that a chat is bound to was imported again after it was deleted.
const isDeleted = ({ chatWorlds, deletedWorldIds }, id) => Boolean(deletedWorldIds?.includes(id)) && !linked(chatWorlds, id).length;

/** A stored memory, or null if there is none. Everything else is a failure, also an answer without a memory in it. */
export async function storedWorld(api, id) {
    let world;
    try { ({ world } = await api.getWorld(id)); }
    catch (error) {
        if (Number(error.status) === 404) return null;
        throw error;
    }
    if (!world?.id) throw new Error(`The stored memory “${id}” could not be read.`);
    return world;
}

// Memories bound to a chat with this name at another place. Their titles name a
// character, so those of other characters do not have to be read. Only if this
// one was renamed, and another one still has its former name, its own memory is
// among the `others`.
async function memoriesOfSameName(chatKey, { context, settings, api }, { except = '', enough = -1, others = false } = {}) {
    const links = settings.chatWorlds, ids = new Set(Object.keys(links).filter(key => key !== chatKey
        && key.startsWith('character:') && chatFileOf(key) === chatFileOf(chatKey)).map(key => links[key]));
    ids.delete(except);
    if (!ids.size) return [];
    const { worlds } = await api.listWorlds(), found = worlds.filter(world => ids.has(world.id));
    // The list can be behind, for example after two devices saved theirs.
    for (const id of ids) if (!worlds.some(world => world.id === id)) {
        const world = await storedWorld(api, id);
        if (world) found.push({ ...world, counts: { retryableDigest: world.extractions?.length } });
    }
    return found.filter(world => !world.corrupt && !(Number(world.counts?.retryableDigest) <= enough)
        && (isNamedAfter(world, context.name2) || !isNamedAfterAny(world, context)) !== others).map(world => world.id);
}

// How well a chat fits the memory it is bound to, if that is another one than
// `world`. Null if that cannot be read.
async function ownClaim(world, key, chat, { settings, api }) {
    const id = settings.chatWorlds[key];
    try { return id && id !== world.id ? claim(await storedWorld(api, id), chat) : 0; }
    catch { return null; }
}

// Another chat with one of these names that can claim the memory more than
// `most`, and that has no memory of its own that fits as well. The character it
// is named after comes first; the others count too, since names can mislead.
// Empty if there is none, null if that is not known.
async function otherOwner(world, files, most, situation) {
    const { chatKey, lookup } = situation, checked = new Set([chatKey]);
    let owner = '', known = true;
    for (const among of [character => isNamedAfter(world, character.name), () => true]) {
        for (const file of new Set(files.filter(Boolean))) {
            const { keys, complete } = await lookup.named(file, among);
            known &&= complete;
            for (const key of keys.filter(key => !checked.has(key))) {
                checked.add(key);
                const chat = await lookup.chat(key), theirs = chat ? claim(world, chat) : 0;
                known &&= Boolean(chat);
                if (theirs <= most) continue;
                const its = await ownClaim(world, key, chat, situation);
                if (its === null) known = false;
                else if (its < theirs) [owner, most] = [key, theirs];
            }
        }
        if (owner) break;
    }
    return owner || (known ? '' : null);
}

/**
 * Whether the memory bound to the open chat may be used for it. Everything that
 * follows loading writes: the copy in the chat file is replaced, and a repair
 * drops whatever does not match the chat. For another chat's memory that would
 * destroy both.
 *
 * Returns null when the binding is fine. Otherwise `bind` is the memory to use
 * instead (none if empty) and `owner` the chat this one belongs to, if it was
 * found.
 */
export async function misplacedBinding(world, situation) {
    const { context, chatKey, settings, api } = situation;
    // The user can choose another chat's memory; the chat file then says so.
    if (readAttachmentHistory(context)?.activeId === world.id) return null;
    const chat = openChat(context), { messages, memory } = chat, named = memory?.id === world.id, own = isNamedAfter(world, chat.name);
    if (!chatKey.startsWith('character:')) {
        // A group has its name for itself. But once its chat is restored, the
        // file can name the memory from before, and the present one is new.
        const former = !named && memory && !hasHistory(world) && !isDeleted(settings, memory.id) && sharesHistory(memory, messages)
            ? await storedWorld(api, memory.id) : null;
        return sharesHistory(former, messages) && await isFree(former, situation) ? { bind: former.id, owner: '' } : null;
    }
    // A chat without messages can also be one that is still loading.
    if (!messages.length && (named || own || !isNamedAfterAny(world, context))) return null;
    if (named && sharesHistory(world, messages)) return null;

    const here = claim(world, chat), history = hasHistory(world), { complete } = sharedHistory(world, messages), parent = parentKeyOf(situation);
    // It can be the right chat's, but not the memory it had last: older versions
    // left copies behind when a character moved, and a new branch can have the
    // name of a deleted one. The chat file names the right one, if it names any.
    // If all of it fits, only one with more Digests can be more recent.
    const portable = !named && memory && !isDeleted(settings, memory.id) && sharesHistory(memory, messages) ? memory.id : '';
    const others = portable ? [portable]
        : await memoriesOfSameName(chatKey, situation, { except: world.id, enough: complete ? world.extractions?.length : -1 });
    // An empty memory has nothing to lose, but it can hide the right one, or be
    // filled here and then be taken for another character's.
    const stray = !history && !own && isNamedAfterAny(world, context);
    // No other chat can claim more of one that fits completely.
    const files = [chatKey, ...Object.keys(world.sources || {})].map(chatFileOf);
    const owner = !history || complete ? '' : await otherOwner(world, files, here, situation);
    let bind = '', matched = Math.max(here, 0), candidate = null, failure = null, unsure = false;
    for (const id of others) {
        candidate = await storedWorld(api, id).catch(error => { failure ??= error; return null; });
        const match = sharedHistory(candidate, messages);
        // An older copy must not bring back what was erased in the chat's own
        // memory. An empty one can also be left over from a deleted character.
        const erased = !history && !portable && Number(world.revision) > 0 && (own || candidate?.name === world.name)
            && String(candidate?.updatedAt || '') < String(world.updatedAt || '');
        if (erased || !match.related) continue;
        // The one that the chat file names is the right one. Any other has to show it.
        const right = portable || match.matched > matched && (owner || match.complete || here <= 0) && await isOwn(candidate, situation);
        if (!right) continue;
        const elsewhere = await claimedElsewhere(candidate, situation);
        if (elsewhere === null) unsure = true;
        else if (!elsewhere) [bind, matched] = [id, match.matched];
    }
    // Without a binding, the copy in the chat file is attached or copied.
    if (bind || owner || stray || !history && portable) return { bind, owner: owner || '' };
    if (here > 0) {
        // The file names another memory. Using this one would make it forget that,
        // and its copy can be all there is of it.
        if (portable && failure) throw failure;
        const more = portable && sharedHistory(memory, messages).matched > here;
        if (more && (!candidate || !parent) || portable && unsure && !parent) return { bind, owner: '' };
        // Another chat may have more of it, and a repair here would drop that. With
        // this character's name it is used even so: chats are edited more often than
        // copied, and SillyTavern might never give a better answer.
        if (owner === null && !own) throw notKnown();
        return await isLeftover(world, situation) ? { bind, owner: '' } : null;
    }
    if (!history) return null;
    if (failure) throw failure;
    // Without its first message a chat no longer matches its own memory, but its
    // file still names it. Otherwise this can be a new chat with a name that
    // another one had before.
    return named && (own || !isNamedAfterAny(world, context)) ? null : { bind, owner: '' };
}

// A new branch can have the name that another chat had before it was renamed or
// deleted. A memory left over from that one parts from the branch: it has other
// messages where the branch still has its parent's. Changing a message instead
// makes both memories differ from the chat. The copy that the branch's file got
// from the parent, which can also be empty, shows more. A branch's own memory
// lacks no more than the last Digest of it.
async function isLeftover(world, situation) {
    const { messages, memory } = openChat(situation.context), parent = parentKeyOf(situation);
    if (!parent) return false;
    const { complete, rejoins } = sharedHistory(world, messages);
    if (memory && memory.id !== world.id && (!hasHistory(memory) || sharesHistory(memory, messages))) {
        return !complete && !rejoins || contradicts(world, memory, messages)
            || fittingDigests(memory, messages) > (world.extractions?.length || 0) + 1;
    }
    return !complete && contradicts(world, await parentMemory(parent, situation), messages);
}

// Whether a memory that was built under this chat's name is its own. Not knowing
// counts as no: a branch then only gets a copy of what fits.
async function isOwn(world, situation) {
    const { complete, related, rejoins } = sharedHistory(world, openChat(situation.context).messages);
    return (complete || related && (rejoins || !parentKeyOf(situation))) && !await isLeftover(world, situation);
}

/**
 * The identifier that this chat's memory has inside, if the present one can
 * simply take its place: its character moved in the list, the chat was renamed,
 * or an older version did not replace it everywhere. Otherwise empty.
 */
export async function formerIdentifier(world, situation) {
    const { context, chatKey } = situation, [source, ...more] = Object.keys(world.sources || {});
    if (!source || more.length) return '';
    if (source === chatKey) return hasFormerChatKeys(world, chatKey) ? source : '';
    if (chatFileOf(source) && chatFileOf(source) === chatFileOf(chatKey)) return source;
    return sharesHistory(world, openChat(context).messages) && !await usedElsewhere(world, situation) ? source : '';
}

/** Applies what misplacedBinding found, without losing track of either memory. */
export function correctBinding(links, chatKey, world, { bind, owner }) {
    if (bind) links[chatKey] = bind;
    else delete links[chatKey];
    if (owner && !links[owner]) links[owner] = world.id;
    if (!linked(links, world.id).length && hasHistory(world)) links[unknownPlace(links, chatFileOf(chatKey))] = world.id;
}

// Another chat can have gone on with the memory that this chat's file names.
// Then the copy in the file has more of this chat than what is stored now.
const lostHistory = (world, { messages, memory }) => Number(world.revision) >= Number(memory.revision)
    && sharedHistory(world, messages).matched < sharedHistory(memory, messages).matched;

/**
 * Whether a chat has to get its own copy of the memory that its file names,
 * because the stored one is or was used by another chat.
 */
export const needsCopy = async (stored, situation) => lostHistory(stored, openChat(situation.context)) || await usedElsewhere(stored, situation);

/**
 * The memory of a chat that has no binding under its present identifier,
 * because its character moved in the list or the chat was renamed. Returns null
 * for a new branch or a copied chat, whose original still uses the memory, and
 * fails if that is not known.
 */
export async function movedMemory(situation) {
    const { context, chatKey, settings, api } = situation, parent = parentKeyOf(situation);
    const chat = openChat(context), { messages, memory, name } = chat;
    if (!messages.length) return null;
    // Only all of it proves that a memory is this chat's, unless it was built
    // under this name. A branch can have the former name of its parent, though.
    const underThisName = source => chatFileOf(source) === chatFileOf(chatKey) && parent !== chatKey;
    // The chat file names its memory. In a new branch that is its parent's, so
    // this is checked before anything is read.
    if (memory?.id && !isDeleted(settings, memory.id) && (sharesHistory(memory, messages) || isNamedAfter(memory, name))
        && await isFree(memory, situation, false)) {
        const world = await storedWorld(api, memory.id), [source, ...more] = Object.keys(world?.sources || {});
        if (world && !lostHistory(world, chat) && await isFree(world, situation)) {
            // The copy can be ahead of files that are still syncing. An imported
            // memory starts again at revision 0, but it was saved later.
            const ahead = Number(memory.revision) > Number(world.revision) && !(memory.updatedAt < world.updatedAt);
            if (!source || more.length || ahead) return null;
            // What does not fit would be dropped, and a missing parent can come back.
            const { related, complete } = sharedHistory(world, messages), sameName = underThisName(source);
            return complete || related && (sameName || !parent) || sameName && isNamedAfter(world, name) ? world : null;
        }
    }
    // Without that, bindings under the same name can lead to it.
    for (const others of [false, true]) {
        const found = [];
        for (const id of await memoriesOfSameName(chatKey, situation, { others })) {
            const world = await storedWorld(api, id), sources = Object.keys(world?.sources || {}), { matched, complete } = sharedHistory(world, messages);
            if (sources.length === 1 && (complete || underThisName(sources[0])) && await isOwn(world, situation)) found.push({ world, matched });
        }
        if (!found.length) continue;
        // Nothing that has less of this chat can take the place of the copy in its
        // file. A branch only has its parent's there, unless that is not stored.
        const own = memory && !isDeleted(settings, memory.id) && (!parent || !await storedWorld(api, memory.id));
        const copied = own ? sharedHistory(memory, messages).matched : 0;
        found.sort((a, b) => b.matched - a.matched || String(b.world.updatedAt || '').localeCompare(String(a.world.updatedAt || '')));
        for (const { world, matched } of found) if (matched >= copied && await isFree(world, situation)) return world;
    }
    // With copies in chat files, one without a copy has never had a memory.
    return memory || settings.embedMemoryInChat ? null : await memoryWithoutChat(situation);
}

// Nothing leads to the memory of a chat that was renamed while the extension
// was off. It is one of the same character, its chat does not exist any more,
// and all of it fits.
async function memoryWithoutChat(situation) {
    const { context, settings, api, lookup } = situation, { messages, name } = openChat(context), parent = parentKeyOf(situation);
    if (messages.length < PROOF) return null;
    let best = null, most = PROOF - 1;
    for (const { id, name: title, corrupt, counts } of (await api.listWorlds()).worlds) {
        const keys = linked(settings.chatWorlds, id);
        if (corrupt || !keys.length || !isNamedAfter({ name: title }, name) || Number(counts?.retryableDigest) > messages.length) continue;
        // Reading all of them would take long. Most still have a chat with their name.
        const present = await any(new Set(keys.filter(key => !atUnknownPlace(key)).map(chatFileOf)), async file =>
            (await lookup.named(file, character => character.name === name)).keys.some(key => (settings.chatWorlds[key] || id) === id));
        if (present) continue;
        const world = await storedWorld(api, id), { matched, complete } = sharedHistory(world, messages);
        if (complete && matched > most && Object.keys(world.sources).length === 1 && await isFree(world, situation)) [best, most] = [world, matched];
    }
    // A new branch rather starts from its parent's memory.
    return best && parent && sharedHistory(await parentMemory(parent, situation), messages).matched > most ? null : best;
}

/** The memory of the chat this one was branched from, as far as they have a beginning in common. */
async function parentMemory(parentKey, situation) {
    const { context, settings, api } = situation, { messages } = openChat(context), bound = settings.chatWorlds[parentKey];
    const fitting = async ids => {
        for (const id of ids) {
            const world = await storedWorld(api, id);
            if (sharesHistory(world, messages)) return world;
        }
        return null;
    };
    return await fitting(bound ? [bound] : [])
        || await fitting(await memoriesOfSameName(parentKey, situation));
}

/**
 * What a chat starts from that has no memory of its own and no copy in its file:
 * its parent's memory, if it is a branch, or one that was built under its name,
 * if that fits better. The chat can have been copied from that one, or it was
 * its own. That cannot be told, so it is only copied.
 */
export async function memoryToCopy(parentKey, situation) {
    const { chatKey, context, api } = situation, { messages } = openChat(context);
    let best = await parentMemory(parentKey, situation), most = sharedHistory(best, messages).matched;
    for (const others of [false, true]) for (const id of await memoriesOfSameName(chatKey, situation, { others })) {
        const world = await storedWorld(api, id), { matched, related } = sharedHistory(world, messages);
        if (related && matched > most) [best, most] = [world, matched];
    }
    return best;
}

/** Binds a chat to a memory that was found again. A device where its character has another place keeps its binding. */
export function restoreBinding(links, chatKey, id) {
    for (const key of linked(links, id)) if (atUnknownPlace(key) || chatFileOf(key) !== chatFileOf(chatKey)) delete links[key];
    links[chatKey] = id;
}

/**
 * Whether another chat that still exists uses this memory. Not knowing counts
 * as yes: at worst this chat gets a copy of its own.
 */
export const usedElsewhere = async (world, situation) => await claimedElsewhere(world, situation) !== false;

// Whether no other chat uses it. Fails if that is not known, since one that has
// less must not be taken in its place then.
async function isFree(world, situation, stored) {
    const elsewhere = await claimedElsewhere(world, situation, stored);
    if (elsewhere === null) throw notKnown();
    return !elsewhere;
}

// True, false, or null if it is not known.
async function claimedElsewhere(world, situation, stored = true) {
    const { context, chatKey, settings, lookup } = situation;
    const here = claim(world, openChat(context)), bound = linked(settings.chatWorlds, world.id), file = chatFileOf(chatKey);
    // A stored memory itself also names the chat that used it last. That can be a
    // former name of this one, if a binding shows that it was renamed.
    const renamed = bound.some(key => chatFileOf(key) === file);
    const sources = Object.keys(stored && world.sources || {}).filter(key => !renamed || chatFileOf(key) === file);
    let known = true;
    for (const key of new Set([...bound, ...sources])) {
        if (key === chatKey) continue;
        // Under the same name this can be the same chat at a former place, where
        // a different chat can be now, or the one that this one was copied from.
        // Under another name it is the chat this one was branched, copied or
        // renamed from. The place of that one can have changed, too.
        const sameName = chatFileOf(key) === file, exists = await lookup.exists(key);
        let keys = exists ? [key] : [];
        known &&= exists !== null;
        if ((sameName || exists === false) && key.startsWith('character:')) {
            const chats = await lookup.named(chatFileOf(key), (character, place) => chatKey.startsWith(`character:${place}:`)
                || isNamedAfter(world, character.name));
            known &&= chats.complete;
            keys = [...new Set([...keys, ...chats.keys])].filter(item => item !== chatKey);
        }
        for (const candidate of keys) {
            if (!sameName && bound.includes(key) && (settings.chatWorlds[candidate] || world.id) === world.id) return true;
            const chat = await lookup.chat(candidate);
            known &&= Boolean(chat);
            if (!chat) continue;
            const theirs = claim(world, chat);
            if (sameName) {
                if (theirs >= Math.max(here, 0)) return true;
                continue;
            }
            // A chat that has a better one of its own only has the former name of
            // this one. That was the reason to set a memory aside, too. Without a
            // binding, it is the one of these two that the memory fits better.
            const its = await ownClaim(world, candidate, chat, situation), better = atUnknownPlace(key) || its >= Math.max(theirs, 1);
            if (its === null) known = false;
            else if (better ? theirs > here : bound.includes(key) || theirs >= Math.max(here, 1)) return true;
        }
    }
    return known ? false : null;
}

/**
 * What to bind after SillyTavern renamed a chat: `{ key, id, world, keys, from }`,
 * with the bindings under its old name that this replaces and the identifier the
 * memory has inside. Null if none can be attributed to it; opening the chat then
 * looks for its memory by content. Fails while that is not known.
 */
export async function renamedBinding({ avatarId, groupId, oldFileName, newFileName }, situation) {
    const { context, chatKey, settings, api, lookup } = situation, links = settings.chatWorlds;
    const [from, to] = [oldFileName, newFileName].map(name => String(name || '').replace(/\.jsonl$/iu, ''));
    const place = (context.characters || []).findIndex(character => character.avatar === avatarId);
    const owner = groupId ? `group:${groupId}` : avatarId && place >= 0 ? `character:${place}` : '';
    if (!owner || !from || !to) return null;
    const key = `${owner}:chat:${to}`, exact = `${owner}:chat:${from}`;
    const former = Object.keys(links).filter(item => item === exact || !groupId && item.startsWith('character:') && chatFileOf(item) === from);
    if (!former.length) return null;
    const renamed = chatKey === key ? openChat(context) : await lookup.chat(key);
    const chat = renamed || { messages: [], name: context.characters?.[place]?.name };
    const found = [], ids = new Set(former.map(item => links[item]).filter(Boolean));
    let unsure = !renamed;
    for (const id of ids) {
        const keys = [], world = await storedWorld(api, id).catch(() => { unsure = true; return null; }), its = claim(world, chat);
        for (const item of former.filter(item => links[item] === id)) {
            // What still exists under the old name is a chat of another character.
            // It is only in this one's former place if the memory fits it less.
            const other = item !== exact && await lookup.exists(item) !== false;
            const there = other && its > 0 ? await lookup.chat(item) : null;
            if (!other || there && claim(world, there) < its) keys.push(item);
            else if (its > 0 && !there) unsure = true;
        }
        // Without proof it takes the binding that names this very chat, and no
        // other chat that can claim the memory. A group has its name for itself.
        const accepted = its > 0 || groupId ? keys.length > 0 : its === 0 && keys.includes(exact)
            && !(world && await otherOwner(world, [from], its, { ...situation, chatKey: key }));
        if (accepted) found.push({ id, world, keys, its });
    }
    const names = item => Number(item.id === chat.memory?.id), isExact = item => Number(item.keys.includes(exact));
    const [best, ...copies] = found.sort((a, b) => names(b) - names(a) || b.its - a.its || isExact(b) - isExact(a));
    // One that nothing can be told about now could be the right one.
    if (unsure && (!best || ids.size > 1)) throw notKnown();
    if (!best) return null;
    const [source = exact, ...more] = Object.keys(best.world?.sources || {});
    return {
        key, id: best.id, world: best.world, from: !more.length && chatFileOf(source) === from ? source : '',
        // Older versions can have left copies of it at places its character had before.
        keys: [...best.keys, ...copies.filter(copy => copy.its > 0).flatMap(copy => copy.keys)],
    };
}

/**
 * What a deleted chat leaves behind: bindings, memories to delete, and memories
 * to set aside. SillyTavern only tells the name of the file, and several
 * characters can have a chat with that name, now or before a rename that went
 * unnoticed. So a memory is only deleted if no chat with that name can claim
 * it. If several of this character's are left, only the one at its present
 * place was surely the deleted chat's. `owner` is the name of the
 * character whose chat it was, if known.
 */
export async function leftByDeletedChat(file, kind, owner, { context, settings, api, lookup }) {
    const links = settings.chatWorlds, characters = context.characters || [], left = { keys: [], worlds: [], aside: [] };
    const keys = Object.keys(links).filter(key => key.startsWith(`${kind}:`) && chatFileOf(key) === file && !atUnknownPlace(key));
    const stored = kind === 'group' ? { keys, complete: true } : await lookup.named(file);
    if (!stored.complete) throw notKnown();
    const unclaimed = [];
    for (const id of new Set(keys.map(key => links[key]).filter(Boolean))) {
        const own = keys.filter(key => links[key] === id), world = await storedWorld(api, id);
        const used = await any(stored.keys, async key => {
            if (kind === 'group' || !world) return own.includes(key) && await lookup.exists(key) !== false;
            const chat = await lookup.chat(key);
            return !chat || claim(world, chat) >= 0;
        });
        if (used) continue;
        if (world) unclaimed.push({ id, world, keys: own, name: characters.find(character => isNamedAfter(world, character.name))?.name || '' });
        else left.keys.push(...own);
    }
    // Without a name its character is gone, and with it all of its chats.
    const names = new Set(unclaimed.map(({ name }) => name)), whose = owner || (names.size === 1 ? [...names][0] : '');
    const theirs = unclaimed.filter(({ name }) => kind === 'group' || !name || name === whose);
    const certain = item => kind === 'group' || !whose || theirs.length === 1
        || item.keys.some(key => characters[/^character:(\d+):/u.exec(key)?.[1]]?.name === whose);
    for (const item of theirs) {
        left.keys.push(...item.keys);
        const others = linked(links, item.id).filter(key => !item.keys.includes(key));
        if (await any(others, async key => atUnknownPlace(key) || await lookup.exists(key) !== false)) continue;
        if (certain(item)) left.worlds.push(item.world);
        else left.aside.push(item.id);
    }
    return left;
}

/** Whether everything in `copy` is also in `kept`, so that nothing is lost with it. */
export function holdsNothingElse(copy, kept) {
    const digest = item => JSON.stringify([Number(item.from), Number(item.to), item.result, item.messageFingerprints]);
    const digests = new Set((kept?.extractions || []).map(digest));
    const ids = list => new Set((list || []).map(item => item.id));
    const corrections = ids(kept?.corrections), chronicle = ids(kept?.chronicle);
    return !copy?.continuation && (copy?.extractions || []).every(item => digests.has(digest(item)))
        && (copy?.corrections || []).every(item => corrections.has(item.id))
        && (copy?.chronicle || []).every(item => Number(item.level) === 0 || chronicle.has(item.id));
}

/** Whether the copy in the chat file has nothing to do with this chat, and all of it is stored as well. */
export async function isForeignCopy(copy, { context, api }) {
    const { messages } = openChat(context);
    return messages.length > 0 && hasHistory(copy) && !sharesHistory(copy, messages) && holdsNothingElse(copy, await storedWorld(api, copy.id));
}

/**
 * Bindings without those that are only left over from places a character had
 * before: every chat with that name has a memory that fits it at least as well,
 * or there is none and it is not known whose memory it was.
 */
export async function presentBindings(situation) {
    const { settings, api, lookup } = situation, links = settings.chatWorlds || {}, present = { ...links }, names = new Map();
    for (const key of Object.keys(links)) {
        if (key.startsWith('character:') && chatFileOf(key)) names.set(chatFileOf(key), [...names.get(chatFileOf(key)) || [], key]);
    }
    const superseded = async (world, chats) => !await any(chats, async key => {
        const chat = await lookup.chat(key);
        return !chat || (await ownClaim(world, key, chat, situation) ?? 0) < Math.max(claim(world, chat), 1);
    });
    for (const [file, keys] of names) {
        const unknown = keys.filter(atUnknownPlace);
        if (!unknown.length && new Set(keys.map(key => links[key])).size < 2) continue;
        const chats = await lookup.named(file);
        if (!chats.complete) continue;
        if (!chats.keys.length) {
            for (const key of unknown) delete present[key];
            continue;
        }
        for (const key of keys.filter(key => !chats.keys.includes(key))) {
            const world = await storedWorld(api, links[key]);
            if (world && await superseded(world, chats.keys)) delete present[key];
        }
    }
    return present;
}
