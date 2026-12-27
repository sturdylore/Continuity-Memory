import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { correctBinding, holdsNothingElse, restoreBinding, storedWorld } from '../extension/chat-bindings.js';
import { chatFileOf, hasFormerChatKeys, moveWorldToChatKey } from '../extension/chat-key.js';
import { openChat, sharesHistory, unknownPlace } from '../extension/chat-lookup.js';
import { canSafelySaveChatMetadata } from '../extension/chat-metadata-save-guard.js';
import { resolveDeletedChatBinding, resolveRenamedChatBinding } from '../extension/chat-ownership.js';
import { analyzeBranchDivergence, analyzeTailRollback } from '../extension/coverage.js';
import { digestStabilityRepairFrom } from '../extension/digest-policy.js';
import { replayStoredDigests } from '../extension/memory-model.js';
import { collectFingerprintMessages, collectMemoryEligibleMessages, fingerprintMessage } from '../extension/message-digest.js';
import { createPortableSnapshot, PORTABLE_SCHEMA_VERSION, portableSnapshotIsNewer, portableSnapshotMatches } from '../extension/portable-state.js';
import { stableStoryMessages } from '../extension/story-cadence.js';
import { planStoryMutationRecovery } from '../extension/story-checkpoints.js';
import { conversation, memoryOf, storageOf } from './helpers/memories.js';

// What is decided about a binding is covered in chat-bindings.test.js. Here the
// decision is given, and the tests are about what it changes.

function install(module, names, scope) {
    const source = readFileSync(new URL(`../extension/${module}.js`, import.meta.url), 'utf8');
    for (const name of names) {
        const match = source.match(new RegExp(`(?:export )?(?:async )?function ${name}\\([^]*?^}`, 'm'));
        assert.ok(match, name);
        vm.runInContext(match[0].replace(/^export /u, ''), scope);
    }
}

const former = 'character:0:chat:main', key = 'character:1:chat:main', story = conversation(17, 'The voyage');
const voyage = memoryOf('voyage', 'Nira · main', former, story);
const other = memoryOf('other', 'Zed · main', key, conversation(9, 'The harbour'));
const unavailable = () => { throw Object.assign(new Error('Not available'), { status: 503 }); };

function loading({ found = null, from = '' } = {}) {
    const storage = storageOf(voyage), settings = { chatWorlds: { [key]: 'voyage' } }, runtime = { generation: 0 };
    const scope = vm.createContext({
        api: storage.api, runtime, correctBinding, moveWorldToChatKey, structuredClone, confirmingBinding: null, console: { warn() {} },
        getContext: () => ({ saveSettingsDebounced: () => storage.log.push('settings') }), getChatKey: () => key, getSettings: () => settings,
        createChatLookup: () => null, misplacedBinding: async () => found, formerIdentifier: async world => world.sources[from] ? from : '',
    });
    install('engine', ['confirmBinding'], scope);
    const load = (current = () => true) => scope.confirmBinding(structuredClone(storage.stored.get('voyage')), current);
    return { ...storage, settings, runtime, scope, load };
}

test('a memory that belongs to another chat is let go before anything is written to it', async () => {
    const { load, settings, stored, log } = loading({ found: { bind: 'other', owner: 'character:2:chat:main' } });
    assert.equal(await load(), null);
    assert.deepEqual(settings.chatWorlds, { [key]: 'other', 'character:2:chat:main': 'voyage' });
    assert.deepEqual(stored.get('voyage'), voyage);
    assert.deepEqual(log, ['settings']);
});

test('a memory gets the present identifier of its chat once, even if it is loaded twice at once', async () => {
    const { load, stored, log } = loading({ from: former });
    const worlds = await Promise.all([load(), load()]);
    assert.deepEqual(worlds.map(world => Object.keys(world.sources)), [[key], [key]]);
    assert.equal(JSON.stringify(stored.get('voyage')).includes(former), false);
    assert.deepEqual(log, ['save voyage']);
    // Later it is looked at again.
    stored.get('voyage').revision = 9;
    assert.equal((await load()).revision, 9);
    // One that has it already is used as it is.
    const settled = loading();
    assert.deepEqual(await settled.load(), voyage);
    assert.deepEqual(settled.log, []);
});

test('nothing is changed for a chat that is not open any more', async () => {
    for (const options of [{ found: { bind: '', owner: '' } }, { from: former }]) {
        const { load, settings, log } = loading(options);
        assert.equal(await load(() => false), null);
        assert.deepEqual(settings.chatWorlds, { [key]: 'voyage' });
        assert.deepEqual(log, []);
    }
});

test('if a chat is opened again meanwhile, or in another tab, what was stored first is used', async () => {
    for (const [request, answered] of [[1, false], [1, true]]) {
        const { load, runtime, requests, log } = loading({ from: former });
        let again;
        requests.during = async (number, done) => {
            if (again || number !== request || done !== answered) return;
            runtime.generation++;
            again = load();
            await again;
        };
        const world = await load();
        assert.deepEqual([Object.keys(world.sources), Object.keys((await again).sources)], [[key], [key]]);
        assert.deepEqual(log, ['save voyage']);
    }
    // Unless that was something else.
    const { load, stored, requests } = loading({ from: former });
    requests.during = number => { if (number === 1) stored.get('voyage').revision++; };
    await assert.rejects(load(), /Revision conflict/u);
});

test('a memory that cannot be stored now is only used if nothing else could change it', async () => {
    const moved = loading({ from: former });
    moved.scope.api.saveWorld = unavailable;
    await assert.rejects(moved.load(), /Not available/u);
    // What an older version left behind is of no use to anyone. It is replaced here, and stored with the next Digest.
    const present = moveWorldToChatKey(voyage, former, key), left = loading({ from: key });
    left.stored.set('voyage', { ...present, corrections: [{ operations: [{ protectedThrough: { 'character:7:chat:main': 3 } }] }] });
    left.scope.api.saveWorld = unavailable;
    assert.deepEqual((await left.load()).corrections[0].operations[0].protectedThrough, { [key]: 3 });
});

// The handlers of SillyTavern's events. A deletion is looked at a moment later.
function handlers({ links = {}, worlds = [], open = '', ...given }) {
    const storage = storageOf(...worlds);
    const settings = { chatWorlds: links };
    const runtime = { world: null, queue: [], lastError: '' };
    const timers = [];
    const scope = vm.createContext({
        api: storage.api, runtime, console: { warn() {} }, deletedChats: new Map(), deletedChatsTimer: null, CHANGED_CHATS_RETRIES: 4,
        setTimeout: (task, wait) => timers.push({ task, wait }), clearTimeout: id => { if (id) timers[id - 1] = null; },
        chatFileOf, holdsNothingElse, moveWorldToChatKey, resolveDeletedChatBinding, resolveRenamedChatBinding, storedWorld, unknownPlace,
        getContext: () => ({
            characters: [{ name: 'Zed' }, { name: 'Nira' }], characterId: 1,
        }), getChatKey: () => open, getSettings: () => settings, saveSettings: () => storage.log.push('settings'),
        createChatLookup: () => null, purgeEmbeddingIndex: async id => { storage.log.push(`purge ${id}`); },
        invalidateRuntimeWork: () => storage.log.push('stop Digests'), invalidateStoryWork: () => storage.log.push('stop Story'),
        updateRuntime: patch => Object.assign(runtime, patch), onChatChanged: async () => { storage.log.push('open again'); }, ...given,
    });
    install('index', [
        'changedChatsWait', 'onChatDeleted', 'forgetSoon', 'forgetDeletedChats', 'dropBindings', 'deleteUnusedWorld', 'renameFailed', 'onChatRenamed',
    ], scope);
    const later = async () => {
        const waits = [];
        for (const timer of timers.splice(0)) if (timer) { waits.push(timer.wait); await timer.task(); }
        return waits;
    };
    return { ...storage, links, settings, runtime, scope, later };
}

test('after a deletion exactly what was decided is deleted, set aside or let go', async () => {
    const asked = [];
    const links = {
        [former]: 'voyage', [key]: 'other', 'character:2:chat:main': 'third', 'character:3:chat:main': 'arc',
        'character:4:chat:main': 'kept',
    };
    const worlds = ['third', 'arc', 'kept'].map(id => ({ ...other, id }));
    const { scope, later, stored, log, settings } = handlers({ links, worlds: [voyage, other, ...worlds], leftByDeletedChat: async (...args) => {
        asked.push(args.slice(0, 3));
        return { keys: Object.keys(links).slice(0, 4), worlds: [voyage, { ...worlds[1], continuation: {} }], aside: ['third'] };
    } });
    await scope.onChatDeleted('main', 'character');
    // SillyTavern waits for this, so nothing is asked or deleted yet.
    assert.deepEqual([asked, log], [[], []]);
    assert.deepEqual(await later(), [500]);
    assert.deepEqual(asked, [['main', 'character', 'Nira']]);
    assert.deepEqual(log, ['settings', 'purge voyage', 'delete voyage']);
    assert.deepEqual([...stored.keys()], ['other', 'third', 'arc', 'kept']);
    assert.deepEqual(links, { 'character:4:chat:main': 'kept', 'character:moved:chat:main': 'third' });
    // A checkpoint or a restored backup may still bring its own copy along.
    assert.equal(settings.deletedWorldIds, undefined);
    // A chat that no binding names has nothing to look for.
    await scope.onChatDeleted('unknown', 'character');
    assert.deepEqual(await later(), []);
});

test('the work for a deleted memory is stopped first, other work goes on', async () => {
    for (const [open, processing, expected] of [
        ['voyage', true, ['stop Digests', 'stop Story']], ['voyage', false, ['stop Story']], ['other', true, []],
    ]) {
        const { scope, later, runtime, log } = handlers({
            links: { [key]: 'voyage' }, worlds: [voyage], leftByDeletedChat: async () => ({ keys: [key], worlds: [voyage], aside: [] }),
        });
        Object.assign(runtime, { world: { id: open }, processing });
        await scope.onChatDeleted('main', 'character');
        await later();
        assert.deepEqual(log, ['settings', ...expected, 'purge voyage', 'delete voyage']);
    }
});

test('chats that are deleted together are looked at together', async () => {
    let lookups = 0;
    const files = [], { scope, later } = handlers({
        links: {
            'character:1:chat:a': 'x', 'character:1:chat:b': 'y', 'group:7:chat:c': 'z',
        }, createChatLookup: () => { lookups++; return null; },
        leftByDeletedChat: async (file, kind, owner) => { files.push([file, kind, owner]); return { keys: [], worlds: [], aside: [] }; },
    });
    for (const file of ['a', 'b']) await scope.onChatDeleted(file, 'character');
    await scope.onChatDeleted('c', 'group');
    assert.deepEqual(await later(), [500]);
    assert.deepEqual([lookups, files.splice(0)], [1, [['a', 'character', 'Nira'], ['b', 'character', 'Nira'], ['c', 'group', '']]]);
    // The next time, these are done.
    await scope.onChatDeleted('a', 'character');
    await later();
    assert.deepEqual(files, [['a', 'character', 'Nira']]);
});

test('while it is not known whose memory it was, it is kept, and the user is told in the end', async () => {
    const { scope, later, stored, runtime, links } = handlers({
        links: { [key]: 'voyage' }, worlds: [voyage], leftByDeletedChat: async () => unavailable(),
    });
    await scope.onChatDeleted('main', 'character');
    const waits = [];
    for (let time = 0; time < 5; time++) {
        assert.equal(runtime.lastError, '');
        waits.push(...await later());
    }
    assert.deepEqual(waits, [500, 2000, 8000, 32000, 128000]);
    assert.match(runtime.lastError, /“main” was kept/u);
    assert.deepEqual(await later(), []);
    assert.ok(stored.has('voyage'));
    assert.deepEqual(links, { [key]: 'voyage' });
});

test('a memory that a chat has taken over in the meantime is not deleted', async () => {
    const taken = { 'character:1:chat:checkpoint': 'voyage' };
    for (const early of [true, false]) {
        const { scope, later, stored, links, log } = handlers({ links: { [key]: 'voyage' }, worlds: [voyage], leftByDeletedChat: async () => {
            if (early) Object.assign(links, taken);
            return { keys: [key], worlds: [voyage], aside: [] };
        } });
        if (!early) scope.purgeEmbeddingIndex = async () => { Object.assign(links, taken); };
        await scope.onChatDeleted('main', 'character');
        await later();
        assert.ok(stored.has('voyage'));
        assert.deepEqual(log, ['settings'], 'It keeps its embedding index, too.');
    }
});

test('a memory that is gone already needs no second attempt', async () => {
    for (const [error, waits] of [[{ status: 404 }, []], [{ status: 503 }, [2000]]]) {
        const { scope, later } = handlers({
            links: { [key]: 'voyage' }, worlds: [voyage], leftByDeletedChat: async () => ({ keys: [key], worlds: [voyage], aside: [] }),
        });
        scope.api.deleteWorld = async () => { throw Object.assign(new Error('Not deleted'), error); };
        await scope.onChatDeleted('main', 'character');
        await later();
        assert.deepEqual(await later(), waits);
    }
});

test('a chat that gets the name of a deleted one meanwhile keeps its memory', async () => {
    const { scope, later, stored, links } = handlers({ links: { [key]: 'voyage' }, worlds: [voyage, other], leftByDeletedChat: async () => {
        links[key] = 'other';
        return { keys: [key], worlds: [voyage], aside: [] };
    } });
    await scope.onChatDeleted('main', 'character');
    await later();
    assert.deepEqual([links, [...stored.keys()]], [{ [key]: 'other' }, ['other']]);
    // One that was to be set aside can also have found its chat meanwhile.
    const found = handlers({ links: { [key]: 'voyage' }, worlds: [voyage], leftByDeletedChat: async () => {
        found.links['character:1:chat:found'] = 'voyage';
        return { keys: [key], worlds: [], aside: ['voyage'] };
    } });
    await found.scope.onChatDeleted('main', 'character');
    await found.later();
    assert.deepEqual(found.links, { 'character:1:chat:found': 'voyage' });
});

const event = { avatarId: 'Nira.png', oldFileName: 'main.jsonl', newFileName: 'renamed.jsonl' }, renamed = 'character:1:chat:renamed';
const binding = { key: renamed, id: 'voyage', keys: [former], world: voyage, from: former };

test('a renamed chat keeps its memory, which gets the new identifier', async () => {
    for (const [open, whose] of [['', event], [renamed, event], ['', { ...event, avatarId: undefined, groupId: '7' }]]) {
        const { scope, stored, links, log } = handlers({
            links: { [former]: 'voyage' }, worlds: [voyage], open, renamedBinding: async () => binding,
        });
        await scope.onChatRenamed(whose);
        assert.deepEqual(links, { [renamed]: 'voyage' });
        assert.deepEqual(Object.keys(stored.get('voyage').sources), [renamed]);
        assert.deepEqual(log, ['settings', 'save voyage', ...open ? ['open again'] : []]);
    }
    // A memory of two chats, or one that has it already, is not changed.
    for (const from of ['', renamed]) {
        const { scope, links, log } = handlers({
            links: { [former]: 'voyage' }, worlds: [voyage], renamedBinding: async () => ({ ...binding, from }),
        });
        await scope.onChatRenamed(event);
        assert.deepEqual([links, log], [{ [renamed]: 'voyage' }, ['settings']]);
    }
    // The binding counts more than the identifier inside, which opening the chat replaces as well.
    const { scope, links } = handlers({ links: { [former]: 'voyage' }, worlds: [voyage], renamedBinding: async () => binding });
    scope.api.saveWorld = unavailable;
    await scope.onChatRenamed(event);
    assert.deepEqual(links, { [renamed]: 'voyage' });
    // Without a decision nothing is touched.
    const unknown = handlers({ links: { [former]: 'voyage' }, worlds: [voyage], renamedBinding: async () => null });
    await unknown.scope.onChatRenamed(event);
    assert.deepEqual([unknown.links, unknown.log], [{ [former]: 'voyage' }, []]);
});

test('two chats can be renamed right after each other, the second one to the former name of the first', async () => {
    const second = { ...other, id: 'second' }, links = { [key]: 'voyage', 'character:1:chat:draft': 'second' };
    let answer;
    const first = new Promise(resolve => { answer = resolve; });
    const { scope } = handlers({ links, worlds: [voyage, second], renamedBinding: async ({ oldFileName }) => {
        if (oldFileName === 'draft') return { key, id: 'second', keys: ['character:1:chat:draft'], world: second, from: '' };
        await first;
        return { key: renamed, id: 'voyage', keys: [key], world: voyage, from: '' };
    } });
    const running = scope.onChatRenamed(event);
    await scope.onChatRenamed({ ...event, oldFileName: 'draft', newFileName: 'main' });
    answer();
    await running;
    assert.deepEqual([links[key], links[renamed], links['character:1:chat:draft']], ['second', 'voyage', undefined]);
});

test('while it is not known which memory a renamed chat had, that is tried again', async () => {
    // Left behind, the old binding would be taken for that of the next chat with its old name.
    let attempts = 0;
    const answered = handlers({
        links: { [former]: 'voyage' }, worlds: [voyage], renamedBinding: async () => ++attempts < 3 ? unavailable() : binding,
    });
    await answered.scope.onChatRenamed(event);
    assert.deepEqual([await answered.later(), await answered.later(), await answered.later()], [[500], [2000], []]);
    assert.deepEqual([answered.links, answered.runtime.lastError], [{ [renamed]: 'voyage' }, '']);
    const never = handlers({ links: { [former]: 'voyage' }, worlds: [voyage], renamedBinding: async () => unavailable() });
    await never.scope.onChatRenamed(event);
    for (const wait of [500, 2000, 8000, 32000]) {
        assert.equal(never.runtime.lastError, '');
        assert.deepEqual(await never.later(), [wait]);
    }
    assert.match(never.runtime.lastError, /rename failed/u);
    assert.deepEqual([await never.later(), never.links, never.log], [[], { [former]: 'voyage' }, []]);
});

test('a copy that was made under the new name is only deleted if the memory holds all of it', async () => {
    const copy = { ...voyage, id: 'copy', extractions: voyage.extractions.slice(0, 2) };
    const corrected = { ...copy, corrections: [{ id: 'by-hand' }] };
    const rename = async (made, more = {}) => {
        const { scope, stored, links, log } = handlers({
            links: { [former]: 'voyage', [renamed]: 'copy', ...more }, worlds: [voyage, ...made ? [made] : []],
            renamedBinding: async () => binding,
        });
        await scope.onChatRenamed(event);
        if (Object.values(links).includes('copy') && !Object.keys(more).length) assert.equal(log.at(-1), 'settings');
        return [[...stored.keys()], links];
    };
    assert.deepEqual(await rename(copy), [['voyage'], { [renamed]: 'voyage' }]);
    assert.deepEqual(await rename(corrected), [['voyage', 'copy'], { [renamed]: 'voyage', 'character:moved:chat:renamed': 'copy' }]);
    assert.deepEqual(await rename(copy, { 'character:1:chat:other': 'copy' }), [
        ['voyage', 'copy'], { [renamed]: 'voyage', 'character:1:chat:other': 'copy' },
    ]);
    assert.deepEqual(await rename(null), [['voyage'], { [renamed]: 'voyage' }]);
});

test('without the character, only the single binding of a chat that is gone is moved', async () => {
    const unnamed = { ...event, avatarId: undefined };
    const rename = async (links, exists) => {
        const { scope } = handlers({ links, worlds: [voyage, other], createChatLookup: () => ({ exists: async () => exists }) });
        await scope.onChatRenamed(unnamed);
        return links;
    };
    assert.deepEqual(await rename({ [key]: 'voyage' }, false), { [renamed]: 'voyage' });
    assert.deepEqual(await rename({ [key]: 'voyage' }, true), { [key]: 'voyage' });
    assert.deepEqual(await rename({}, false), {});
    await assert.rejects(rename({ [key]: 'voyage', [former]: 'other' }, false), /Could not identify which renamed chat/u);
});

function panel({ copies = true, links = { [former]: 'voyage' }, ...given } = {}) {
    const storage = storageOf(voyage), settings = { embedMemoryInChat: copies, chatWorlds: links }, runtime = { world: null };
    const scope = vm.createContext({
        api: storage.api, runtime, console: { warn() {} }, hasFormerChatKeys, moveWorldToChatKey, restoreBinding, storedWorld,
        getContext: () => ({}), getChatKey: () => key, createChatLookup: () => null,
        getSettings: () => settings, saveSettings: () => storage.log.push('settings'), updateRuntime: patch => Object.assign(runtime, patch),
        embedWorldInChat: async world => { storage.log.push(`copy ${world.id}`); },
        clearPortableSnapshot: async () => { storage.log.push('no copy'); }, ...given,
    });
    install('ui', ['attachMovedMemory', 'worldIsSharedElsewhere'], scope);
    return { ...storage, links, runtime, scope };
}

test('a memory that was found again is moved to the chat, and stays where it is if the chat is not open any more', async () => {
    for (const copies of [true, false]) {
        const { scope, links, runtime, log } = panel({ copies, movedMemory: async () => structuredClone(voyage) });
        const world = await scope.attachMovedMemory(() => true);
        assert.deepEqual([world.id, Object.keys(world.sources), runtime.world], ['voyage', [key], world]);
        assert.deepEqual(links, { [former]: 'voyage', [key]: 'voyage' });
        assert.deepEqual(log, ['save voyage', 'settings', copies ? 'copy voyage' : 'no copy']);
    }
    // Only the binding can be missing.
    const unbound = panel({ links: {}, movedMemory: async () => moveWorldToChatKey(voyage, former, key) });
    await unbound.scope.attachMovedMemory(() => true);
    assert.deepEqual([unbound.links, unbound.log], [{ [key]: 'voyage' }, ['settings', 'copy voyage']]);
    // Another chat can be opened before it is found, or while it is stored.
    for (const [still, changes] of [[0, []], [1, ['save voyage']]]) {
        const { scope, links, log } = panel({ movedMemory: async () => structuredClone(voyage) });
        let asked = 0;
        assert.equal(await scope.attachMovedMemory(() => asked++ < still), null);
        assert.deepEqual([links, log], [{ [former]: 'voyage' }, changes]);
    }
    // If it cannot be looked for, the chat goes on like one without a memory.
    assert.equal(await panel({ movedMemory: unavailable }).scope.attachMovedMemory(() => true), null);
});

test('a memory only counts as shared while the other chat uses it, or if that is not known', async () => {
    const shared = async (more, id = 'voyage') => await panel({
        usedElsewhere: async () => false, ...more,
    }).scope.worldIsSharedElsewhere(id);
    assert.equal(await shared(), false);
    assert.equal(await shared({ usedElsewhere: async () => true }), true);
    for (const links of [
        { [key]: 'voyage' }, { [key]: 'voyage', [former]: 'other' },
    ]) assert.equal(await shared({ links, usedElsewhere: async () => true }), false);
    assert.equal(await shared({ links: { [former]: 'missing' } }, 'missing'), true);
});

// A chat that has the memory `voyage`, and shows these messages now.
function repairing(chat, given = {}) {
    const own = moveWorldToChatKey(voyage, former, key), storage = storageOf(own), settings = { chatWorlds: { [key]: 'voyage' } };
    const runtime = { world: structuredClone(own), processing: false, health: { schemaVersion: 12 } }, open = { key };
    const scope = vm.createContext({
        api: storage.api, runtime, structuredClone, console: { warn() {} }, queueMicrotask() {}, processQueue() {},
        analyzeBranchDivergence, analyzeTailRollback, collectFingerprintMessages, collectMemoryEligibleMessages, correctBinding,
        digestStabilityRepairFrom, fingerprintMessage, openChat, planStoryMutationRecovery, replayStoredDigests, sharesHistory,
        stableStoryMessages, getContext: () => ({ chat, saveSettingsDebounced: () => storage.log.push('settings') }),
        getSettings: () => settings, getChatKey: () => open.key, getBoundWorldId: () => settings.chatWorlds[open.key] || '',
        getProcessingCoverage: () => ({}), updateRuntime: patch => Object.assign(runtime, patch),
        embedWorldInChat: async world => { storage.log.push(`copy ${world.id}`); }, ...given,
    });
    install('engine', ['requireRetryStorage', 'getBranchRepairStatus', 'getTailRollbackStatus', 'repairDivergedBranch', 'repairTailRollback'], scope);
    return { ...storage, own, settings, runtime, open, scope };
}

test('a memory is not emptied because its chat has none of the messages left', async () => {
    // SillyTavern can show only the greeting if it could not load the chat, or an older chat was restored.
    for (const [chat, repair] of [
        [story.slice(0, 1), 'repairDivergedBranch'], [story.slice(0, 1), 'repairTailRollback'], [conversation(9, 'Another'), 'repairDivergedBranch'],
    ]) {
        const { scope, stored, own, settings, runtime, log } = repairing(chat);
        await scope[repair]({ sourceMutation: true });
        assert.deepEqual(stored.get('voyage'), own);
        const [, fresh] = [...stored.keys()];
        assert.deepEqual(settings.chatWorlds, { [key]: fresh, 'character:moved:chat:main': 'voyage' });
        assert.deepEqual([runtime.world.id, runtime.world.extractions, runtime.processing], [fresh, [], false]);
        assert.deepEqual(log, [`import ${fresh}`, 'settings', `copy ${fresh}`]);
    }
});

test('after a change in the chat, its memory only loses what does not fit any more', async () => {
    const edited = story.map((message, index) => index === 1 ? { ...message, mes: 'Not at all.' } : message);
    for (const [chat, digests] of [[story.slice(0, 11), 2], [edited, 0]]) {
        const { scope, stored, settings, log } = repairing(chat);
        assert.equal((await scope.repairDivergedBranch({ sourceMutation: true })).repaired, true);
        assert.equal(stored.get('voyage').extractions.length, digests);
        assert.deepEqual([settings.chatWorlds, log], [{ [key]: 'voyage' }, ['save voyage', 'copy voyage']]);
    }
});

test('a repair that ends after another chat was opened leaves that one alone', async () => {
    for (const [chat, left] of [[story.slice(0, 11), ['save voyage']], [story.slice(0, 1), ['import copy-1', 'delete copy-1']]]) {
        const { scope, requests, open, settings, runtime, log } = repairing(chat);
        requests.during = () => { open.key = 'character:1:chat:other'; runtime.world = null; };
        await scope.repairDivergedBranch({ sourceMutation: true });
        assert.deepEqual([log, runtime.world, runtime.processing], [left, null, false]);
        assert.deepEqual(settings.chatWorlds, { [key]: 'voyage' });
    }
});

test('only the memory of the open chat gets into its file', async () => {
    const saved = [], context = { chatId: 'main', characterId: 1, chat: story, chatMetadata: {}, saveMetadata: async () => { saved.push(1); } };
    const settings = { embedMemoryInChat: true, chatWorlds: { [key]: 'voyage' } };
    const scope = vm.createContext({
        canSafelySaveChatMetadata, createPortableSnapshot, portableSnapshotIsNewer, portableSnapshotMatches, METADATA_KEY: 'continuityMemory',
        getContext: () => context, getSettings: () => settings, getBoundWorldId: () => settings.chatWorlds[key] || '', console: { warn() {} },
    });
    install('portable', ['saveChatMetadata', 'embedWorldInChat'], scope);
    for (const force of [true, false]) assert.equal(await scope.embedWorldInChat(other, { force }), false);
    delete settings.chatWorlds[key];
    assert.equal(await scope.embedWorldInChat(voyage), false);
    assert.deepEqual([context.chatMetadata, saved], [{}, []]);
    settings.chatWorlds[key] = 'voyage';
    assert.equal(await scope.embedWorldInChat(voyage), true);
    assert.deepEqual([context.chatMetadata.continuityMemory.schemaVersion, context.chatMetadata.continuityMemory.world.id], [
        PORTABLE_SCHEMA_VERSION, 'voyage',
    ]);
});
