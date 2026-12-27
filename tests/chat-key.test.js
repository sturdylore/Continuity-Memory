import assert from 'node:assert/strict';
import test from 'node:test';
import { addChroniclePromotion } from '../extension/chronicle.js';
import { chatFileOf, hasFormerChatKeys, moveWorldToChatKey } from '../extension/chat-key.js';
import { createFileStorageApi } from '../extension/file-storage.js';
import { applyCorrectionProposal } from '../extension/memory-correction.js';
import { applyManualMemoryEdit } from '../extension/memory-edit.js';
import { mergeExtraction, replayStoredDigests } from '../extension/memory-model.js';
import { fingerprintMessage } from '../extension/message-digest.js';
import { digestAnchorPrefix } from '../extension/temporal-anchors.js';

const former = 'character:1:chat:main', present = 'character:2:chat:renamed';
const messages = Array.from({ length: 96 }, (_, index) => ({ index, name: index % 2 ? 'Guide' : 'Player', text: `Message ${index}.` }));

function storage() {
    const files = new Map();
    const reply = (body, status = 200) => ({ ok: status < 400, status, statusText: '',
        text: async () => typeof body === 'string' ? body : JSON.stringify(body), json: async () => body });
    return createFileStorageApi({ fetchFn: async (url, options) => {
        const name = decodeURIComponent(url.slice(12).split('?')[0]);
        if (url.startsWith('/user/files/')) return files.has(name) ? reply(files.get(name)) : reply('missing', 404);
        const body = JSON.parse(options.body);
        if (url.endsWith('/verify')) return reply(Object.fromEntries(body.urls.map(url => [url, files.has(url.slice(12))])));
        if (url.endsWith('/upload')) files.set(body.name, Buffer.from(body.data, 'base64').toString());
        else files.delete(body.path.replace('user/files/', ''));
        return reply({});
    } });
}

const result = part => ({
    chronicleEntry: `Mara crossed part ${part}. She kept walking.`,
    sceneCapsule: { title: `Part ${part}`, opening: `Mara crossed part ${part}.`, beats: ['She kept walking.'], closing: 'Night fell.',
        participants: ['Mara'], importance: 3, temporal: { frame: 'main narrative', relation: 'after', elapsed: '', certainty: 'implicit' } },
    scene: { location: `Place ${part}`, time: 'Night', participants: ['Mara'], activity: 'Walking', mood: 'Calm' },
    entities: [{ name: 'Mara', type: 'person', aliases: [], description: `Traveller seen in part ${part}.`, importance: 3 }],
    facts: [{ subject: 'Mara', predicate: 'carries', value: `Burden ${part}`, category: 'possession', importance: 3, persistence: 'persistent' }],
    states: [{ subject: 'Mara', attribute: 'location', value: `Place ${part}`, scope: 'ongoing', operation: 'set', importance: 3 }],
    relationships: [{ from: 'Mara', to: 'Ansel', kind: 'ally', status: `Status ${part}`, dynamic: 'They travel together.', importance: 3 }],
    identityResolutions: [], recordMerges: [],
    events: [{ title: `Event ${part}`, summary: `Something happened in part ${part}.`, participants: ['Mara'], importance: 3 }],
    threads: [{ title: 'The crossing', status: 'open', detail: `Part ${part} is behind them.`, importance: 3 }], backgrounds: [],
});
const digests = (world, chatKey, parts) => world.extractions.filter(item => item.chatKey === chatKey && item.to < parts * 8).sort((a, b) => a.from - b.from);

/** Twelve Digests, an edit by hand, a deletion and a Chronicle parent, all made under one identifier. */
async function story(chatKey) {
    const api = storage();
    let world = (await api.createWorld('Mara · main')).world;
    const save = async next => { world = (await api.saveWorld(next)).world; };
    for (let part = 0; part < 12; part++) await save(mergeExtraction(structuredClone(world), result(part), {
        chatKey, from: part * 8, to: part * 8 + 7, allowStateUpdates: true,
        messageFingerprints: messages.slice(part * 8, part * 8 + 8).map(message => ({ index: message.index, fingerprint: fingerprintMessage(message) })),
    }));
    await save(applyManualMemoryEdit(world, { category: 'facts', id: world.facts[0].id }, { value: 'A lighter burden' }, { chatKey, to: 95 }).world);
    const corrected = structuredClone(world);
    applyCorrectionProposal(corrected, { instruction: 'x', summary: 'x', operations: [{ action: 'delete', category: 'events', targetId: world.events[2].id }] }, { chatKey, to: 95 });
    await save(corrected);
    const promoted = structuredClone(world);
    addChroniclePromotion(promoted, { title: 'Arc', summary: 'Mara crossed the first parts.', turningPoints: [], closingState: 'Night.', participants: ['Mara'] },
        promoted.chronicle.filter(item => item.level === 0).slice(0, 10));
    await save(promoted);
    return { api, world };
}

// Everything except what differs between two memories that were made the same way.
function content(world) {
    const { replayJournal, ...memory } = world, names = new Map();
    const text = JSON.stringify(memory, (key, value) => /At$|^revision$|^checksum$/u.test(key) ? undefined : value);
    return text.replace(/\b[a-z]+(?:[-_][a-z]+)*[-_][0-9a-f]{8}(?:-?[0-9a-f]+)*\b/gu, id => names.get(id) || names.set(id, `id-${names.size}`).get(id));
}

test('a moved memory is what it would have been under its new identifier from the start', async () => {
    const { world } = await story(former), before = structuredClone(world);
    assert.equal(hasFormerChatKeys(world, former), false);
    const moved = moveWorldToChatKey(world, former, present);
    assert.deepEqual(world, before, 'The original is not changed.');
    for (const trace of [former, digestAnchorPrefix(former)]) assert.equal(JSON.stringify(moved).includes(trace), false, trace);
    assert.equal(content(moved), content((await story(present)).world));
    assert.equal(hasFormerChatKeys(moved, present), false);
    assert.deepEqual(moveWorldToChatKey(moved, present, former).facts, world.facts);
});

test('a Chronicle parent, an edit by hand and the undo history survive a move and the next replay', async () => {
    const { api, world } = await story(former);
    const moved = (await api.saveWorld(moveWorldToChatKey(world, former, present))).world;
    const stepped = structuredClone(moved), replayed = structuredClone(moved);
    delete replayed.replayJournal;
    assert.equal(replayStoredDigests(stepped, present, digests(stepped, present, 11)).rewound, true);
    replayStoredDigests(replayed, present, digests(replayed, present, 11));
    for (const next of [stepped, replayed]) {
        assert.deepEqual(next.chronicle.filter(item => item.level === 1).map(item => item.title), ['Arc']);
        assert.equal(next.facts.find(item => item.subject === 'Mara').value, 'A lighter burden');
        assert.equal(next.events.some(item => item.title === 'Event 2'), false);
        assert.equal(JSON.stringify(next).includes(former), false);
    }
});

test('what a move by an older version left behind is recognised and replaced', async () => {
    const moved = moveWorldToChatKey((await story(former)).world, former, present);
    const left = {
        'an anchor': world => { for (const item of world.capsules) item.temporal.anchorId = item.temporal.anchorId.replace(digestAnchorPrefix(present), digestAnchorPrefix(former)); },
        'a correction': world => { world.corrections[0].operations = JSON.parse(JSON.stringify(world.corrections[0].operations).replaceAll(present, former)); },
        'a Chronicle node': world => { world.chronicle[3].chatKey = former; },
        'an observation': world => { world.facts[0].observationSources = [{ chatKey: former, from: 0, to: 7 }]; moved.facts[0].observationSources = [{ chatKey: present, from: 0, to: 7 }]; },
        'an earlier value': world => { world.states[0].history = [{ value: 'x', sources: [{ chatKey: former, from: 0, to: 7 }] }]; moved.states[0].history = [{ value: 'x', sources: [{ chatKey: present, from: 0, to: 7 }] }]; },
        'the story so far': world => { world.storySoFar = { [former]: { text: 'x' } }; moved.storySoFar = { [present]: { text: 'x' } }; },
    };
    for (const [what, leave] of Object.entries(left)) {
        const world = structuredClone(moved);
        leave(world);
        assert.equal(hasFormerChatKeys(world, present), true, what);
        const repaired = moveWorldToChatKey(world, present, present);
        assert.equal(hasFormerChatKeys(repaired, present), false, what);
        assert.equal(content(repaired), content(moved), what);
    }
});

test('a memory that two chats share is not taken for one with a former identifier', async () => {
    const { world } = await story(former);
    world.sources[present] = { processedMessages: [] };
    assert.equal(hasFormerChatKeys(world, former), false);
    assert.throws(() => moveWorldToChatKey(world, former, present), /different source/u);
    assert.deepEqual(moveWorldToChatKey(world, present, present), world);
});

test('an edit that was made before a continuation still names the chat it was made in', async () => {
    const { world } = await story(present);
    world.continuation = { originWorldId: 'origin', attachedChatKey: present };
    world.corrections = [{ id: 'edit', manualEdit: { before: { chatKey: former } }, operations: [{ category: 'capsules', beforeSelector: `${former}|0|7` }] }];
    assert.equal(hasFormerChatKeys(world, present), false);
    const moved = moveWorldToChatKey(world, present, 'character:3:chat:renamed');
    assert.equal(moved.continuation.attachedChatKey, 'character:3:chat:renamed');
    assert.equal(moved.corrections[0].operations[0].beforeSelector, `${former}|0|7`);
});

test('where two identifiers of one chat meet, an edit reaches as far as before', () => {
    const world = { sources: { [present]: {} }, corrections: [{ operations: [{ protectedThrough: { [former]: 40, [present]: 12 } }] }] };
    assert.deepEqual(moveWorldToChatKey(world, present, present).corrections[0].operations[0].protectedThrough, { [present]: 40 });
});

test('an identifier tells the chat file, whatever is in its name', () => {
    assert.equal(chatFileOf('character:12:chat:Mara - 2026-12-24@10h00m00s'), 'Mara - 2026-12-24@10h00m00s');
    assert.equal(chatFileOf('character:12:chat:odd:chat:name'), 'odd:chat:name');
    assert.equal(chatFileOf('group:1766:chat:2026-12-24'), '2026-12-24');
    for (const other of ['', undefined, 'chat', 'character:12']) assert.equal(chatFileOf(other), '');
});
