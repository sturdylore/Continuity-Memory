import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { storedWorld } from '../extension/chat-bindings.js';
import { moveWorldToChatKey } from '../extension/chat-key.js';
import { createContinuationPackage } from '../extension/continuation-handoff.js';
import * as memoryImport from '../extension/memory-import.js';
import { freshResetResiduals } from '../extension/memory-model.js';
import { alignWorldToChat, collectFingerprintMessages } from '../extension/message-digest.js';
import { sealReplayJournal } from '../extension/replay-journal.js';
import { conversation, memoryOf, storageOf } from './helpers/memories.js';

const { readExportedMemory } = memoryImport;
const key = 'character:0:chat:main', story = conversation(17, 'The voyage');
// The chat has a memory with four Digests. The backup is from when it had two.
const voyage = memoryOf('voyage', 'Nira · main', key, story), backup = memoryOf('voyage', 'Nira · main', key, story, 2);
const empty = id => ({ ...memoryOf(id, 'Nira · main', key, story, 0), revision: 3 });

function install(module, names, scope) {
    const source = readFileSync(new URL(`../extension/${module}.js`, import.meta.url), 'utf8');
    for (const name of names) {
        const match = source.match(new RegExp(`(?:async )?function ${name}\\([^]*?^}`, 'm'));
        assert.ok(match, name);
        vm.runInContext(match[0], scope);
    }
}

/** The open chat, what is stored, and the answers to the questions that an import asks. */
function importing({ worlds = [voyage], bound = 'voyage', shared = false, replies = [], ...given } = {}) {
    const storage = storageOf(...worlds), questions = [], kept = [], told = [], context = { chat: story };
    const settings = { chatWorlds: bound ? { [key]: bound } : {}, deletedWorldIds: ['voyage', 'gone'] };
    const runtime = { world: storage.stored.get(bound) || null, generation: 0, queue: [] };
    const scope = vm.createContext({
        ...memoryImport, freshResetResiduals, moveWorldToChatKey, sealReplayJournal, storedWorld, structuredClone, console: { warn() {} },
        api: storage.api, runtime, activeChat: key, attachmentSwitchBusy: false, attachmentRestoreNotice: null,
        getContext: () => context, getSettings: () => settings,
        getChatKey: () => scope.activeChat, getBoundWorldId: () => settings.chatWorlds[scope.activeChat] || '',
        alignWithAttachmentHistory: world => alignWorldToChat(world, collectFingerprintMessages(story), scope.activeChat),
        worldIsSharedElsewhere: async () => shared,
        window: { confirm: question => { questions.push(question); return replies.length ? replies.shift() : true; } },
        toast: (kind, message) => told.push(message),
        updateRuntime: patch => Object.assign(runtime, patch), invalidateRuntimeWork: () => { runtime.generation++; },
        saveSettings: () => { settings.saved = true; }, refreshWorlds: async () => {}, renderRuntime() {},
        assertAttachmentMetadataWritable() {}, forgetAttachmentSelection: () => false,
        embedWorldInChat: async () => true, saveChatConditional: async () => {},
        // Saves both in the chat file, so that Restore previous attachment can return to the one before.
        commitAttachmentSwitch: async (captured, assertCurrent, world, previous) => {
            assertCurrent();
            kept.push(previous.id);
            scope.bindCurrentChat(world.id);
        },
        ...given,
    });
    install('settings', ['bindCurrentChat', 'markWorldDeleted'], scope);
    install('ui', [
        'importWorld', 'attachImportedMemory', 'withAttachmentSwitch', 'verifyMemoryAlignment', 'verifySnapshotAlignment', 'holdsRecords',
    ], scope);
    const digests = () => Object.fromEntries([...storage.stored.values()].map(world => [world.id, world.extractions.length]));
    const importFile = content => scope.importWorld({ text: async () => typeof content === 'string' ? content : JSON.stringify(content) });
    return { ...storage, scope, settings, runtime, questions, kept, told, digests, importFile, bound: () => settings.chatWorlds[key] };
}

test('only a file that Export memory made is read', () => {
    const files = {
        nothing: 'null',
        'a text': '"voyage"',
        'broken text': '{"schemaVersion":',
        'an empty object': {},
        'a list': [],
        'a list of memories': [voyage],
        'a lorebook': { entries: { 0: { key: ['harbour'], content: 'A harbour.' } } },
        'a chat export': '{"user_name":"You"}\n{"name":"Nira","mes":"Hello."}',
        'a portable copy': { schemaVersion: 1, world: voyage },
        'a stored manifest': { schemaVersion: 12, id: 'voyage', sources: {}, shards: {} },
        'lists only': { schemaVersion: 12, sources: [], entities: [], facts: [], events: [], capsules: [], extractions: [] },
        'no version': { ...voyage, schemaVersion: 0 },
    };
    for (const [what, content] of Object.entries(files)) {
        const text = typeof content === 'string' ? content : JSON.stringify(content);
        assert.throws(() => readExportedMemory(text), /not made by Export memory/u, what);
    }
    assert.throws(() => readExportedMemory(JSON.stringify(createContinuationPackage(structuredClone(voyage)))), /Start continuation arc/u);
    assert.deepEqual(readExportedMemory(JSON.stringify(voyage)), voyage);
    // The first versions wrote less.
    const { chronicle, ...old } = { ...empty('old'), schemaVersion: 5 };
    assert.deepEqual(readExportedMemory(JSON.stringify(old)), old);
});

test('a file that is refused, a declined question and the same content change nothing', async () => {
    const wrong = importing(), declined = importing({ replies: [false] }), same = importing();
    await assert.rejects(wrong.importFile({}), /Nothing was changed/u);
    assert.equal(await declined.importFile(backup), null);
    assert.equal((await same.importFile(voyage)).id, 'voyage');
    assert.deepEqual([wrong, declined, same].map(({ questions }) => questions.length), [0, 1, 0]);
    for (const { log, bound } of [wrong, declined, same]) assert.deepEqual([log, bound()], [[], 'voyage']);
    assert.match(same.told[0], /already has exactly this memory/u);
});

test('nothing is imported while Continuity is working, without a chat, or into another chat than the one it was chosen for', async () => {
    const other = 'character:0:chat:other';
    const states = [
        [/Finish or stop/u, { runtime: { processing: true } }],
        [/Finish or stop/u, { runtime: { storyProcessing: true } }],
        [/Finish or stop/u, { runtime: { queue: [{}] } }],
        [/Finish or stop/u, { runtime: { pendingExtractionReview: {} } }],
        [/Finish or stop/u, { scope: { attachmentSwitchBusy: true } }],
        [/Open a chat/u, { scope: { activeChat: '' } }],
        [/Not writable/u, { scope: { assertAttachmentMetadataWritable: () => { throw new Error('Not writable'); } } }],
    ];
    for (const [message, state] of states) {
        const chat = importing();
        for (const part of Object.keys(state)) Object.assign(chat[part], state[part]);
        await assert.rejects(chat.importFile(backup), message);
        assert.deepEqual([chat.log, chat.questions], [[], []]);
    }
    const chat = importing();
    await assert.rejects(
        chat.scope.importWorld({ text: async () => { chat.scope.activeChat = other; return JSON.stringify(backup); } }),
        /open chat changed/u
    );
    assert.deepEqual([chat.log, chat.settings.chatWorlds], [[], { [key]: 'voyage' }]);
});

test('only an import can do without a memory in the open chat', async () => {
    const run = async () => 'done';
    assert.equal(await importing().scope.withAttachmentSwitch(run), 'done');
    assert.equal(await importing({ bound: '' }).scope.withAttachmentSwitch(run, { needsMemory: false }), 'done');
    await assert.rejects(importing({ bound: '' }).scope.withAttachmentSwitch(run), /Open a chat with stored memory/u);
});

test('a backup replaces the stored memory after a question, and what it replaces is kept', async () => {
    const { importFile, questions, digests, stored, kept, bound, settings, told } = importing();
    const world = await importFile(backup);
    assert.equal(questions.length, 1);
    assert.match(questions[0], /already stored here with 4 Digests.*The file has 2 Digests[^]*Replace the stored memory/u);
    assert.doesNotMatch(questions[0], /cannot be read/u);
    assert.match(told[0], /kept as “Nira · main · Before import”/u);
    // With its ID it keeps its embedding index.
    assert.deepEqual([world.id, bound(), digests()], ['voyage', 'voyage', { voyage: 2, 'copy-1': 4 }]);
    assert.deepEqual(kept, ['copy-1']);
    const copy = stored.get('copy-1');
    assert.equal(copy.name, 'Nira · main · Before import');
    assert.deepEqual({ ...copy, id: voyage.id, name: voyage.name, revision: voyage.revision }, voyage);
    assert.deepEqual(settings.deletedWorldIds, ['gone'], 'It does not count as deleted any more.');
});

test('what is stored is not replaced if no complete copy of it can be made first', async () => {
    const chat = importing(), read = chat.scope.api.getWorld;
    chat.scope.api.getWorld = async id => {
        const answer = await read(id);
        if (id === 'copy-1') answer.world.corrections = [{ id: 'damaged' }];
        return answer;
    };
    await assert.rejects(chat.importFile(backup), /could not be copied, so it was not replaced/u);
    assert.deepEqual([chat.digests(), chat.bound()], [{ voyage: 4 }, 'voyage']);
});

test('a stored memory that the chat lost can be replaced, attached as it is, or left alone', async () => {
    for (const [replies, attached, left] of [
        [[true], 'voyage', { voyage: 2, 'copy-1': 4 }], [[false, true], 'voyage', { voyage: 4 }],
        [[false, false], undefined, { voyage: 4 }],
    ]) {
        const { importFile, digests, bound } = importing({ bound: '', replies: [...replies] });
        await importFile(backup);
        assert.deepEqual([bound(), digests()], [attached, left]);
        // The one that the chat has instead is what Restore previous attachment returns to.
        const second = importing({
            worlds: [voyage, memoryOf('present', 'Nira · main', key, story, 3)], bound: 'present', replies: [...replies],
        });
        await second.importFile(backup);
        assert.deepEqual([second.bound(), second.kept], attached ? [attached, ['present']] : ['present', []]);
    }
    // With the same content there is nothing to replace. It can have the identifier from before its character moved.
    const { importFile, questions, digests, stored, bound } = importing({
        worlds: [moveWorldToChatKey(voyage, key, 'character:9:chat:main')], bound: '',
    });
    await importFile(voyage);
    assert.deepEqual([bound(), digests(), questions.length], ['voyage', { voyage: 4 }, 1]);
    assert.doesNotMatch(questions[0], /Replace the stored memory|own copy/u);
    assert.deepEqual(Object.keys(stored.get('voyage').sources), [key]);
});

test('a memory that is stored in the meantime is attached if it fits the chat, and never deleted', async () => {
    const other = { ...backup, id: 'other' }, arriving = (world, more = () => {}) => {
        const chat = importing();
        // Its files arrive with a sync after the import has looked for them.
        chat.requests.during = (number, answered) => {
            if (!chat.questions.length || answered || chat.stored.has('other')) return;
            chat.stored.set('other', world);
            more(chat);
        };
        return chat;
    };
    const fitting = arriving(memoryOf('other', 'Nira · main', key, story, 3));
    assert.equal((await fitting.importFile(other)).extractions.length, 3);
    assert.equal(fitting.bound(), 'other');
    const foreign = arriving(memoryOf('other', 'Zed · main', key, conversation(9, 'The harbour')));
    await assert.rejects(foreign.importFile(other), /Cannot attach the stored copy/u);
    const left = arriving(memoryOf('other', 'Nira · main', key, story, 3), chat => { chat.scope.activeChat = 'character:0:chat:other'; });
    await assert.rejects(left.importFile(other), /changed while switching/u);
    for (const chat of [foreign, left]) assert.deepEqual([chat.stored.has('other'), chat.settings.chatWorlds], [true, { [key]: 'voyage' }]);
});

test('a memory that was emptied gets its backup back, without a copy of nothing', async () => {
    const { importFile, questions, digests, log } = importing({ worlds: [empty('voyage')] });
    await importFile(backup);
    assert.deepEqual([questions.length, digests(), log], [1, { voyage: 2 }, ['save voyage']]);
    assert.doesNotMatch(questions[0], /with 0 Digests/u);
});

test('importing a different memory keeps the one that the chat had, unless there is nothing in it', async () => {
    const filled = importing(), other = { ...backup, id: 'other' };
    await filled.importFile(other);
    assert.match(filled.questions[0], /is kept, and Restore previous attachment returns to it/u);
    assert.deepEqual([filled.bound(), filled.digests(), filled.kept], ['other', { voyage: 4, other: 2 }, ['voyage']]);
    const fresh = importing({ worlds: [empty('fresh')], bound: 'fresh' });
    await fresh.importFile(other);
    assert.deepEqual([fresh.bound(), fresh.digests(), fresh.kept, fresh.runtime.world.id], ['other', { other: 2 }, [], 'other']);
    assert.ok(fresh.settings.deletedWorldIds.includes('fresh'), 'Its copy in other chat files does not come back.');
    assert.ok(fresh.settings.saved);
    assert.doesNotMatch(fresh.questions[0], /is kept|cannot be read|own copy/u);
    const shared = importing({ worlds: [empty('fresh')], bound: 'fresh', shared: true });
    await shared.importFile(other);
    assert.equal(shared.stored.has('fresh'), true, 'Another chat uses it.');
});

test('a memory that another chat uses, or that cannot be read now, is imported as a copy', async () => {
    const shared = importing({ worlds: [voyage, empty('fresh')], bound: 'fresh', shared: true });
    await shared.importFile(backup);
    assert.match(shared.questions[0], /own copy/u);
    assert.deepEqual([shared.bound(), shared.digests().voyage, shared.digests()['copy-2']], ['copy-2', 4, 2]);
    const unreadable = importing({ worlds: [voyage, empty('fresh')], bound: 'fresh' }), read = unreadable.scope.api.getWorld;
    unreadable.scope.api.getWorld = async id => {
        if (id === 'voyage') throw Object.assign(new Error('Files are missing'), { status: 503 });
        return await read(id);
    };
    await unreadable.importFile(backup);
    assert.deepEqual([unreadable.bound() === 'voyage', unreadable.digests().voyage], [false, 4]);
    // The one that the chat has now may be unreadable, too. It is not deleted, and the question says so.
    const present = importing();
    present.scope.api.getWorld = unreadable.scope.api.getWorld;
    await present.importFile({ ...backup, id: 'other' });
    assert.match(present.questions[0], /cannot be read at the moment. It stays stored/u);
    assert.deepEqual([present.bound(), present.digests()], ['other', { voyage: 4, other: 2 }]);
    assert.ok(
        present.settings.deletedWorldIds.includes('voyage') === true && present.settings.deletedWorldIds.length === 2,
        'Nothing was added to the list.'
    );
});

test('an import ends the switch that the chat file has recorded, or the next opening would undo it', async () => {
    // Without copies in chat files, nothing else saves the chat.
    for (const embedded of [true, false]) {
        let saves = 0;
        const { importFile } = importing({
            bound: '', worlds: [], forgetAttachmentSelection: () => true, embedWorldInChat: async () => embedded,
            saveChatConditional: async () => { saves++; },
        });
        await importFile(backup);
        assert.equal(saves, embedded ? 0 : 1);
    }
});

// Whatever happens at whatever moment: the memory with four Digests is stored
// afterwards, and the chat has a memory that is all there.
const files = { 'a backup of the same memory': backup, 'another memory': { ...backup, id: 'other' } };
const interruptions = {
    'no connection': () => { throw Object.assign(new Error('Failed to fetch'), { status: 503 }); },
    'another chat is opened': chat => { chat.scope.activeChat = 'character:0:chat:other'; },
    'another memory is attached': chat => { chat.settings.chatWorlds[key] = 'third'; },
    'the chat is loaded again': chat => { chat.runtime.generation++; },
    'a Digest starts': chat => { chat.runtime.processing = true; },
};
for (const [what, file] of Object.entries(files)) for (const [event, interrupt] of Object.entries(interruptions)) {
    test(`an import that is interrupted costs no memory: ${what}, ${event}`, async () => {
        const counted = importing({ worlds: [voyage, { ...voyage, id: 'third' }] });
        await counted.importFile(file);
        const { made } = counted.requests;
        assert.ok(made >= 3);
        for (const answered of [false, true]) for (let number = 1; number <= made; number++) {
            const chat = importing({ worlds: [voyage, { ...voyage, id: 'third' }] });
            const at = `request ${number}, ${answered ? 'before its answer' : 'before it is made'}`;
            let before = null, busy = true;
            chat.requests.during = (request, done) => {
                busy &&= chat.scope.attachmentSwitchBusy;
                if (request !== number || done !== answered) return;
                before = chat.log.length;
                interrupt(chat);
            };
            const finished = await chat.importFile(file).then(Boolean, () => false);
            assert.deepEqual([busy, chat.scope.attachmentSwitchBusy], [true, false], at);
            assert.ok(chat.digests().voyage === 4 || chat.digests()['copy-2'] === 4, at);
            assert.equal(chat.settings.chatWorlds['character:0:chat:other'], undefined, at);
            const { sources, extractions } = chat.stored.get(chat.bound());
            assert.equal(sources[key].processedMessages.length, extractions.length * 4, at);
            if (event === 'no connection' || finished) continue;
            // From then on only the request that was being made still changes something, and what the import had added is removed.
            const changes = chat.log.slice(before);
            assert.ok(changes.filter(change => !change.startsWith('delete')).length <= (answered ? 0 : 1), `${at}: ${changes}`);
            if (chat.digests().voyage === 4) assert.deepEqual(Object.keys(chat.digests()), ['voyage', 'third'], at);
        }
    });
}
