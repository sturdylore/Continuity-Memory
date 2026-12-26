import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { ATTACHMENT_HISTORY_KEY, assertAttachmentMetadataWritable, attachmentSelection, loadPreviousAttachment, readAttachmentHistory, saveAttachmentSwitch, verifyAttachmentRestore } from '../../extension/attachment-history.js';
import { forkWorldToBranch, recoverTruncatedChatPrefix } from '../../extension/branch-cache.js';
import * as bindings from '../../extension/chat-bindings.js';
import { chatFileOf, hasFormerChatKeys, moveWorldToChatKey } from '../../extension/chat-key.js';
import { createChatLookup, unknownPlace } from '../../extension/chat-lookup.js';
import { canSafelySaveChatMetadata } from '../../extension/chat-metadata-save-guard.js';
import * as ownership from '../../extension/chat-ownership.js';
import { latestCompleteDigestMessageIndex, partitionDigestStabilityBuffer } from '../../extension/digest-policy.js';
import * as memoryImport from '../../extension/memory-import.js';
import { freshResetResiduals, mergeExtraction, promoteStoredTailSnapshot } from '../../extension/memory-model.js';
import { alignWorldToChat, collectFingerprintMessages, collectMemoryEligibleMessages, fingerprintMessage } from '../../extension/message-digest.js';
import { createPortableSnapshot, PORTABLE_SCHEMA_VERSION, portableSnapshotIsNewer, portableSnapshotMatches } from '../../extension/portable-state.js';
import { normalizeRelationshipDescriptions } from '../../extension/reconciliation-policy.js';
import { sealReplayJournal, withMatchingReplayJournal } from '../../extension/replay-journal.js';

const PART = 4;
const read = name => readFileSync(new URL(`../../extension/${name}.js`, import.meta.url), 'utf8');
const [ui, engine, index, portable, settingsSource] = ['ui', 'engine', 'index', 'portable', 'settings'].map(read);
const failure = (message, status) => Object.assign(new Error(message), { status });

function install(source, names, scope) {
    for (const name of names) {
        const match = source.match(new RegExp(`(?:export )?(?:async )?function ${name}\\([^]*?^}`, 'm'));
        if (!match) throw new Error(`${name} was not found.`);
        vm.runInContext(match[0].replace(/^export /u, ''), scope);
    }
}

const emptyMemory = () => ({ schemaVersion: 12, scene: null, sources: {}, ...Object.fromEntries(['entities', 'facts', 'states', 'relationships', 'events', 'capsules',
    'arcs', 'eras', 'chronicle', 'extractions', 'threads', 'backgrounds', 'corrections'].map(key => [key, []])) });

function digestResult(text) {
    return {
        chronicleEntry: `${text} It went on.`,
        sceneCapsule: { title: text, opening: text, beats: ['It went on.'], closing: 'Night fell.', participants: ['Mara'], importance: 3,
            temporal: { frame: 'main narrative', relation: 'after', elapsed: '', certainty: 'implicit' } },
        scene: { location: 'Harbour', time: 'Night', participants: ['Mara'], activity: 'Walking', mood: 'Calm' },
        entities: [], facts: [{ subject: text, predicate: 'was', value: `said: ${text}`, category: 'event', importance: 3, persistence: 'persistent' }],
        states: [], relationships: [], identityResolutions: [], recordMerges: [], events: [], threads: [], backgrounds: [],
    };
}

/**
 * A SillyTavern small enough for tests: a list of characters, their chat files,
 * the endpoints that Continuity asks and the events that it listens to. What
 * runs in it are the extension's own functions, taken from its modules.
 */
export function createTavern({ embedMemoryInChat = true, year = 2026 } = {}) {
    const characters = [], groups = new Map(), files = new Map(), stored = new Map(), timers = [];
    const settings = { enabled: true, embedMemoryInChat, chatWorlds: {}, deletedWorldIds: [], extractionBatchMessages: PART };
    const runtime = { world: null, generation: 0, processing: false, storyProcessing: false, queue: [], lastError: '', storageError: '' };
    let open = null, ids = 0;
    // Every request goes through here, so that a test can let any one of them
    // fail or do something else meanwhile, before it had an effect or after.
    const requests = { made: 0, failing: 0, late: false, meanwhile: null };
    const requested = async (what, answer) => {
        const number = ++requests.made, fails = number === requests.failing;
        await requests.meanwhile?.(number, false);
        if (fails && !requests.late) throw failure(`${what} failed`, 503);
        const result = structuredClone(await answer());
        await requests.meanwhile?.(number, true);
        if (fails) throw failure(`The answer to ${what} was lost`, 503);
        return result;
    };

    const world = id => stored.get(id) || (() => { throw failure('World not found', 404); })();
    const store = (value, revision) => {
        const next = { ...structuredClone(value), revision, updatedAt: new Date(Date.UTC(year, 0, 1) + ++ids * 1000).toISOString() };
        stored.set(next.id, next);
        return next;
    };
    const api = {
        health: () => requested('health', () => ({ ok: true })),
        listWorlds: () => requested('listWorlds', () => ({ worlds: [...stored.values()].map(({ id, name, updatedAt, extractions }) => ({ id, name, updatedAt,
            counts: { retryableDigest: extractions?.length || 0 } })) })),
        getWorld: id => requested('getWorld', () => ({ world: world(id) })),
        createWorld: name => requested('createWorld', () => ({ world: store({ ...emptyMemory(), id: `world-${++ids}`, name }, 0) })),
        saveWorld: value => requested('saveWorld', () => {
            const current = world(value.id);
            if (Number(current.revision) !== Number(value.revision)) throw failure('Revision conflict', 409);
            return { world: store(value, current.revision + 1) };
        }),
        importWorld: value => requested('importWorld', () => stored.has(value.id) ? { existing: true, world: world(value.id) }
            : { world: store({ ...value, id: value.id || `world-${++ids}` }, 0) }),
        deleteWorld: id => requested('deleteWorld', () => { world(id); stored.delete(id); return { ok: true }; }),
    };

    const place = name => characters.findIndex(character => character.name === name);
    const chatsOf = name => files.get(name) || files.set(name, new Map()).get(name);
    const answers = {
        '/api/characters/chats': ({ avatar_url: avatar }) => {
            const name = avatar.replace('.png', '');
            return files.has(name) ? [...files.get(name).keys()].map(file => ({ file_name: `${file}.jsonl` })) : { error: true };
        },
        '/api/characters/get': ({ avatar_url: avatar }) => place(avatar.replace('.png', '')) >= 0 ? {} : failure('Not found', 404),
        '/api/chats/get': ({ avatar_url: avatar, file_name: file }) => {
            const chat = files.get(avatar.replace('.png', ''))?.get(file);
            return chat ? [{ user_name: 'You', chat_metadata: chat.metadata }, ...chat.messages] : {};
        },
        '/api/chats/group/get': ({ id }) => groups.get(id) ? [{ chat_metadata: groups.get(id).metadata }, ...groups.get(id).messages] : [],
    };
    const fetchFn = (url, { body }) => requested(url, () => answers[url](JSON.parse(body)))
        .then(result => ({ ok: !(result instanceof Error), status: result instanceof Error ? 404 : 200, json: async () => result }));

    const getContext = () => ({
        characters, groupId: open?.group || null, characterId: open?.name === undefined ? undefined : String(place(open.name)),
        name1: 'You', name2: open?.name || open?.group || '', chatId: open?.file, chat: open?.messages || [], chatMetadata: open?.metadata || {},
        getRequestHeaders: () => ({}), saveSettingsDebounced() {}, saveMetadata: async () => { await requested('saveMetadata', () => saveChat()); },
    });
    const chatKey = () => !open ? '' : open.group ? `group:${open.group}:chat:${open.file}` : `character:${place(open.name)}:chat:${open.file}`;
    const saveChat = () => {
        const { messages, metadata } = structuredClone(open);
        if (open.group) groups.set(open.file, { messages, metadata });
        else chatsOf(open.name).set(open.file, { messages, metadata });
    };

    const log = [], questions = [], replies = [], toasts = [];
    const scope = vm.createContext({
        structuredClone, Number, console: { ...console, warn: (...args) => log.push(args.map(value => value?.message || value).join(' ')) },
        ...ownership, ...bindings, ...memoryImport, chatFileOf, hasFormerChatKeys, moveWorldToChatKey, unknownPlace, createChatLookup: context => createChatLookup(context, fetchFn),
        ATTACHMENT_HISTORY_KEY, assertAttachmentMetadataWritable, attachmentSelection, loadPreviousAttachment, readAttachmentHistory, saveAttachmentSwitch, verifyAttachmentRestore,
        alignWorldToChat, collectFingerprintMessages, collectMemoryEligibleMessages, forkWorldToBranch, recoverTruncatedChatPrefix, sealReplayJournal, withMatchingReplayJournal,
        latestCompleteDigestMessageIndex, partitionDigestStabilityBuffer, promoteStoredTailSnapshot, freshResetResiduals, normalizeRelationshipDescriptions,
        createPortableSnapshot, PORTABLE_SCHEMA_VERSION, portableSnapshotIsNewer, portableSnapshotMatches, canSafelySaveChatMetadata, METADATA_KEY: 'continuityMemory',
        worlds: [], refreshingWorlds: null, pendingStorageRetry: null, creatingChatMemory: null, loadingBoundWorld: null, confirmingBinding: null, attachmentSwitchBusy: false,
        deletedChats: new Map(), deletedChatsTimer: null, DELETED_CHATS_WAIT_MS: 500, DELETED_CHATS_RETRIES: 4, clearTimeout: id => { timers[id - 1] = null; }, setTimeout: task => timers.push(task),
        api, runtime, getContext, getSettings: () => settings, saveSettings() {}, getChatKey: chatKey, getBoundWorldId: () => settings.chatWorlds[chatKey()] || '',
        exportChatKey: file => chatKey().replace(/:chat:.*$/su, `:chat:${file}`), characters, fetch: fetchFn,
        // A question is answered with what the test expects next, otherwise with OK.
        window: { confirm: question => { questions.push(question); return replies.length ? replies.shift() : true; } },
        updateRuntime: patch => Object.assign(runtime, patch), renderRuntime() {}, toast: (...args) => toasts.push(args), isTransientApiError: () => false, getRequestHeaders: () => ({}),
        blockSyncedRecovery() {}, clearRetrievalExpansionCache() {}, saveChatConditional: async () => { await requested('saveChat', () => saveChat()); }, attachmentRestoreNotice: null,
        inheritBranchEmbeddings: async () => {}, purgeEmbeddingIndex: async () => {}, stopEmbeddingIndexing() {}, invalidateStoryWork() {}, reconnectDetachedExtraction() {},
        invalidateRuntimeWork: () => { runtime.generation++; },
    });
    install(portable, ['getPortableSnapshot', 'saveChatMetadata', 'embedWorldInChat', 'clearPortableSnapshot'], scope);
    install(ui, ['syncAttachmentSelection', 'alignWithAttachmentHistory', 'verifyMemoryAlignment', 'branchParentChatKey', 'checkLoadedChatWorld', 'refreshWorlds',
        'refreshCurrentChatWorlds', 'recoverSuperiorSyncedWorld', 'reconcileBoundWorldSource', 'recoverStoredWorldForCurrentChat', 'recoverTruncatedPortableMemory',
        'loadBoundWorldOnce', 'attachMovedMemory', 'ensureCurrentChatMemory', 'worldIsSharedElsewhere', 'verifySnapshotAlignment', 'holdsRecords', 'importWorld',
        'attachImportedMemory', 'withAttachmentSwitch', 'commitAttachmentSwitch', 'forgetAttachmentSelection', 'restorePreviousAttachment'], scope);
    install(settingsSource, ['bindCurrentChat', 'markWorldDeleted'], scope);
    install(engine, ['confirmBinding', 'loadBoundWorld'], scope);
    install(index, ['onChatDeleted', 'forgetSoon', 'forgetDeletedChats', 'deleteUnusedWorld', 'onChatRenamed'], scope);
    const report = error => { runtime.lastError = error.message; };
    scope.onChatChanged = async () => {
        Object.assign(runtime, { world: null, generation: runtime.generation + 1, lastError: '', storageError: '' });
        await scope.refreshWorlds({ background: true }).catch(report);
    };

    const tavern = {
        characters, settings, runtime, stored, requests, log, questions, replies, toasts, scope, chatKey, fetchFn, getContext,
        chats: chatsOf,
        /** SillyTavern loads the open chat again when its character has another place. */
        async addCharacter(name, at = characters.length) {
            characters.splice(at, 0, { name, avatar: `${name}.png`, get chat_size() { return files.get(name)?.size || 0; } });
            if (open?.name) await tavern.open(open.name, open.file);
        },
        async open(name, file) {
            const { messages, metadata } = structuredClone(chatsOf(name).get(file) || { messages: [], metadata: {} });
            open = { name, file, messages, metadata };
            await scope.onChatChanged();
            return runtime.world;
        },
        async openGroup(group, file) {
            const { messages, metadata } = structuredClone(groups.get(file) || { messages: [], metadata: {} });
            open = { group, file, messages, metadata };
            await scope.onChatChanged();
            return runtime.world;
        },
        close() { open = null; runtime.world = null; },
        /** Adds messages, and a Digest for every four that another one follows. */
        async write(count, { topic = `${open.name || open.group} in ${open.file}`, digest = true, speaker = 'Narrator' } = {}) {
            for (let number = 0; number < count; number++) {
                const at = open.messages.length;
                open.messages.push({ name: at % 2 ? 'You' : speaker, is_user: at % 2 === 1, mes: `${topic}, line ${at}.` });
            }
            saveChat();
            if (!digest) return runtime.world;
            let memory = await scope.ensureCurrentChatMemory(true);
            const messages = collectFingerprintMessages(open.messages), key = chatKey();
            for (let from = 0; from + PART < messages.length; from += PART) {
                if (memory.extractions.some(item => item.from === from)) continue;
                const part = messages.slice(from, from + PART);
                memory = (await api.saveWorld(mergeExtraction(structuredClone(memory), digestResult(part.at(-1).text), {
                    chatKey: key, from, to: from + PART - 1, allowStateUpdates: true,
                    messageFingerprints: part.map(message => ({ index: message.index, fingerprint: fingerprintMessage(message) })),
                }))).world;
            }
            runtime.world = memory;
            await scope.embedWorldInChat(memory);
            return memory;
        },
        /** What SillyTavern does for a checkpoint; a branch is opened as well. */
        checkpoint(file, length = open.messages.length) {
            const metadata = { ...structuredClone(open.metadata), main_chat: open.file };
            chatsOf(open.name).set(file, { messages: structuredClone(open.messages.slice(0, length)), metadata });
        },
        async rename(name, from, to, event = {}) {
            const chats = chatsOf(name);
            chats.set(to, chats.get(from));
            chats.delete(from);
            if (open?.name === name && open.file === from) await tavern.open(name, to);
            await scope.onChatRenamed({ avatarId: `${name}.png`, oldFileName: `${from}.jsonl`, newFileName: `${to}.jsonl`, ...event }).catch(report);
        },
        /**
         * Renames the open chat's character, whose place changes with its name, and
         * after that the speaker in all of its chats.
         */
        async renameCharacter(name, to, at) {
            const { file } = open, [character] = characters.splice(place(name), 1);
            files.set(to, chatsOf(name));
            files.delete(name);
            characters.splice(at, 0, { name: to, avatar: `${to}.png`, chat_size: character.chat_size });
            await tavern.open(to, file);
            for (const { messages } of chatsOf(to).values()) for (const message of messages) if (!message.is_user) message.name = to;
            await tavern.open(to, file);
        },
        /** Chats of a character that is not selected can only be deleted while no chat is open. */
        async deleteChat(name, file) {
            chatsOf(name).delete(file);
            if (open?.name !== name || open.file === file) tavern.close();
            await scope.onChatDeleted(file, 'character').catch(report);
        },
        async deleteCharacter(name) {
            const names = [...chatsOf(name).keys()];
            files.delete(name);
            if (open?.name === name) tavern.close();
            for (const file of names) await scope.onChatDeleted(file, 'character').catch(report);
            characters.splice(place(name), 1);
            if (open?.name) await tavern.open(open.name, open.file);
        },
        async deleteGroupChat(file) {
            groups.delete(file);
            if (open?.file === file) tavern.close();
            await scope.onChatDeleted(file, 'group').catch(report);
        },
        /** Import memory with a file of this content. */
        importFile: content => scope.importWorld({ text: async () => typeof content === 'string' ? content : JSON.stringify(content) }),
        /** Runs the cleanup that follows deletions. */
        async settle() { for (const task of timers.splice(0)) await task?.(); },
        edit(change) { change(open.messages, open.metadata); saveChat(); },
        /** The Digests of a memory that were made from the open chat, and all of them. */
        fitting(memory = runtime.world) {
            const current = new Map(collectFingerprintMessages(open.messages).map(message => [message.index, fingerprintMessage(message)]));
            const fits = (memory?.extractions || []).filter(item => item.messageFingerprints.every(entry => current.get(entry.index) === entry.fingerprint));
            return [fits.length, memory?.extractions?.length || 0];
        },
    };
    return tavern;
}
