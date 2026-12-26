import assert from 'node:assert/strict';
import test from 'node:test';
import { createContinuationPackage } from '../extension/continuation-handoff.js';
import { readExportedMemory } from '../extension/memory-import.js';
import { createTavern } from './helpers/tavern.js';

/** A chat with four Digests, and a backup from when it had two. */
async function chatWithBackup(options) {
    const t = createTavern(options);
    await t.addCharacter('Nira');
    await t.open('Nira', 'main');
    const backup = structuredClone(await t.write(9));
    const { id } = await t.write(8);
    return { t, id, backup };
}
const state = t => structuredClone({ stored: [...t.stored], links: { ...t.settings.chatWorlds }, chat: t.chats('Nira').get('main') });
const digests = t => [...t.stored.values()].map(world => world.extractions.length).sort();

test('a file that Export memory did not make is refused before anything is asked or changed', async () => {
    const { t } = await chatWithBackup();
    const before = state(t), world = t.runtime.world;
    const files = {
        'an empty object': {}, 'a list': [], 'a lorebook': { entries: { 0: { key: ['harbour'], content: 'A harbour.' } } }, 'broken text': '{"schemaVersion":',
        'a chat export': '{"user_name":"You"}\n{"name":"Nira","mes":"Hello."}', 'a stored manifest': { schemaVersion: 12, id: world.id, sources: {}, shards: {} },
        'a portable copy': { schemaVersion: 1, world },
    };
    for (const [what, content] of Object.entries(files)) await assert.rejects(t.importFile(content), /not made by Export memory/u, what);
    await assert.rejects(t.importFile(createContinuationPackage(structuredClone(world))), /Start continuation arc/u);
    assert.deepEqual(state(t), before);
    assert.deepEqual(t.questions, []);
});

test('exports of the first versions are still accepted', () => {
    const lists = Object.fromEntries(['entities', 'facts', 'states', 'relationships', 'events', 'capsules', 'arcs', 'eras', 'extractions', 'threads', 'corrections'].map(key => [key, []]));
    const world = { schemaVersion: 5, id: 'old', name: 'Old', revision: 3, scene: null, sources: {}, ...lists };
    assert.deepEqual(readExportedMemory(JSON.stringify(world)), world);
});

for (const embedMemoryInChat of [true, false]) test(`a memory that another chat uses is imported as a copy, ${embedMemoryInChat ? 'with' : 'without'} copies in chat files`, async () => {
    const { t, id } = await chatWithBackup({ embedMemoryInChat });
    const file = structuredClone(t.runtime.world);
    t.checkpoint('second');
    t.edit((messages, metadata) => { delete metadata.main_chat; });
    t.chats('Nira').get('second').metadata = {};
    await t.open('Nira', 'second');
    const imported = await t.importFile(file);
    assert.notEqual(imported.id, id);
    assert.match(t.questions.at(-1), /own copy/u);
    assert.deepEqual(t.fitting(), [4, 4]);
    // From here on they go their own ways.
    await t.write(4, { topic: 'Only in the second chat' });
    assert.deepEqual(t.fitting(), [5, 5]);
    assert.equal((await t.open('Nira', 'main')).id, id);
    assert.deepEqual(t.fitting(), [4, 4]);
    assert.equal(JSON.stringify(t.stored.get(id)).includes('second'), false);
});

test('a backup replaces the stored memory after a question, and what it replaced can be restored', async () => {
    const { t, id, backup } = await chatWithBackup();
    const replaced = structuredClone(t.stored.get(id));
    const world = await t.importFile(backup);
    assert.equal(t.questions.length, 1);
    assert.match(t.questions[0], /already stored here with 4 Digests.*The file has 2 Digests[^]*Replace the stored memory/u);
    assert.equal(world.id, id);
    assert.deepEqual(t.fitting(), [2, 2]);
    assert.equal(t.chats('Nira').get('main').metadata.continuityMemory.world.extractions.length, 2);
    const [kept] = [...t.stored.values()].filter(item => item.id !== id);
    assert.equal(kept.name, 'Nira · main · Before import');
    assert.deepEqual(kept.extractions, replaced.extractions);
    // It stays that way when the chat is opened again.
    await t.open('Nira', 'main');
    assert.equal(t.runtime.world.id, id);
    assert.deepEqual(t.fitting(), [2, 2]);
    await t.scope.restorePreviousAttachment();
    assert.equal(t.runtime.world.id, kept.id);
    assert.deepEqual(t.fitting(), [4, 4]);
    assert.deepEqual((await t.open('Nira', 'main')).extractions, replaced.extractions);
});

test('declining a question changes nothing', async () => {
    const { t, backup } = await chatWithBackup();
    const before = state(t);
    t.replies.push(false);
    assert.equal(await t.importFile(backup), null);
    assert.deepEqual(state(t), before);
    // The same content is neither asked about nor stored again.
    t.questions.length = 0;
    assert.equal((await t.importFile(t.runtime.world)).id, t.runtime.world.id);
    assert.deepEqual(t.questions, []);
    assert.deepEqual(state(t), before);
});

test('a stored memory that the chat lost can be attached as it is, or replaced with the file', async () => {
    for (const replies of [[false, true], [true], [false, false]]) {
        const { t, id, backup } = await chatWithBackup();
        t.edit((messages, metadata) => { delete metadata.continuityMemory; });
        delete t.settings.chatWorlds[t.chatKey()];
        t.stored.get(id).name = 'Renamed since';
        await t.open('Nira', 'main');
        assert.equal(t.runtime.world, null);
        t.replies.push(...replies);
        const world = await t.importFile(backup);
        assert.equal(world?.extractions.length, { 'false,true': 4, true: 2, 'false,false': undefined }[replies.join()]);
        assert.deepEqual(digests(t), replies[0] ? [2, 4] : [4]);
        if (world) assert.deepEqual([world.id, (await t.open('Nira', 'main')).id], [id, id]);
    }
});

test('a memory that was emptied gets its backup back, without a copy of nothing', async () => {
    const { t, id, backup } = await chatWithBackup();
    const erased = (await t.scope.api.createWorld('Nira · main')).world;
    t.stored.delete(erased.id);
    t.stored.set(id, { ...erased, id, revision: t.stored.get(id).revision });
    await t.open('Nira', 'main');
    await t.importFile(backup);
    assert.equal(t.questions.length, 1);
    assert.deepEqual(t.fitting(), [2, 2]);
    assert.deepEqual([...t.stored.keys()], [id]);
});

test('a deleted memory that is imported again counts as deleted no more', async () => {
    const { t, id, backup } = await chatWithBackup();
    const remove = () => {
        t.stored.delete(id);
        t.scope.markWorldDeleted(id);
        t.runtime.world = null;
    };
    remove();
    assert.equal((await t.importFile(backup)).id, id);
    assert.deepEqual([...t.settings.deletedWorldIds], []);
    await t.addCharacter('Aaron', 0);
    assert.equal(t.runtime.world?.id, id);
    // The list of an older version still names it.
    t.settings.deletedWorldIds = [id];
    await t.addCharacter('Berta', 0);
    assert.equal(t.runtime.world?.id, id);
    assert.deepEqual(t.fitting(), [2, 2]);
    // One that is really gone does not come back by itself.
    remove();
    await t.addCharacter('Clara', 0);
    assert.equal(t.runtime.world, null);
    assert.equal(t.stored.size, 0);
});

test('importing a different memory keeps the one that the chat had', async () => {
    const { t, id, backup } = await chatWithBackup();
    const other = { ...backup, id: 'from-another-device', name: 'From another device' };
    assert.equal((await t.importFile(other)).id, other.id);
    assert.match(t.questions[0], /is kept, and Restore previous attachment returns to it/u);
    assert.deepEqual(t.fitting(), [2, 2]);
    assert.equal(t.stored.get(id).extractions.length, 4);
    await t.scope.restorePreviousAttachment();
    assert.equal(t.runtime.world.id, id);
    assert.deepEqual(t.fitting(), [4, 4]);
    assert.deepEqual(digests(t), [2, 4]);
});

test('an empty memory that an import replaces does not stay behind', async () => {
    const { t, backup } = await chatWithBackup();
    t.checkpoint('fresh');
    t.chats('Nira').get('fresh').metadata = {};
    await t.open('Nira', 'fresh');
    const { id } = await t.scope.ensureCurrentChatMemory(true);
    await t.importFile({ ...backup, id: 'other' });
    assert.equal(t.stored.has(id), false);
    assert.equal(t.runtime.world.id, 'other');
});

test('a stored memory that cannot be read now is not replaced', async () => {
    const { t, id, backup } = await chatWithBackup();
    const read = t.scope.api.getWorld;
    t.scope.api.getWorld = async wanted => { if (wanted === id) throw Object.assign(new Error('Files are missing'), { status: 503 }); return await read(wanted); };
    const world = await t.importFile(backup);
    assert.notEqual(world.id, id);
    t.scope.api.getWorld = read;
    assert.equal(t.stored.get(id).extractions.length, 4);
    assert.deepEqual(digests(t), [2, 4]);
});

test('importing another memory while the present one cannot be read leaves that one stored, and says so', async () => {
    const { t, id, backup } = await chatWithBackup();
    const read = t.scope.api.getWorld;
    t.scope.api.getWorld = async wanted => { if (wanted === id) throw Object.assign(new Error('Files are missing'), { status: 503 }); return await read(wanted); };
    assert.equal((await t.importFile({ ...backup, id: 'other' })).id, 'other');
    assert.match(t.questions[0], /cannot be read at the moment. It stays stored/u);
    assert.deepEqual(digests(t), [2, 4]);
    assert.equal(t.settings.deletedWorldIds?.includes(id) || false, false);
});

// Which memory every chat has, and what is in it.
async function memories(t) {
    const found = {};
    for (const file of ['main', 'other']) { await t.open('Nira', file); found[file] = [t.runtime.world?.id, ...t.fitting()]; }
    return found;
}
async function twoChats() {
    const { t, id, backup } = await chatWithBackup();
    await t.open('Nira', 'other');
    await t.write(13);
    await t.open('Nira', 'main');
    return { t, id, backup };
}
const imports = { 'a backup of the same memory': backup => backup, 'another memory': backup => ({ ...backup, id: 'another' }) };

for (const [what, prepare] of Object.entries(imports)) test(`opening another chat during an import attaches nothing to it: ${what}`, async () => {
    const { t: counted, backup } = await twoChats();
    counted.requests.made = 0;
    await counted.importFile(prepare(backup));
    const { made } = counted.requests;
    let stopped = 0;
    for (let number = 1; number <= made; number++) {
        const { t, id } = await twoChats();
        const expected = await memories(t);
        await t.open('Nira', 'main');
        let waiting = number;
        for (const [name, call] of Object.entries(t.scope.api)) t.scope.api[name] = async (...args) => {
            const result = await call(...args);
            if (--waiting === 0) await t.open('Nira', 'other');
            return result;
        };
        try { await t.importFile(prepare(structuredClone(backup))); }
        catch (error) { stopped++; assert.match(error.message, /changed/u); }
        waiting = 0;
        const now = await memories(t);
        assert.deepEqual(now.other, expected.other);
        assert.ok(now.main[1] === now.main[2] && now.main[1] >= 2);
        // Whatever was replaced is still there in full, and nothing is left of an
        // import that was stopped before that.
        assert.ok(digests(t).includes(4), `after request ${number}`);
        if (now.main[0] === id && now.main[1] === 4) assert.equal(t.stored.size, 2, `after request ${number}`);
        assert.ok([id, 'another'].includes(now.main[0]));
    }
    assert.ok(stopped > 1);
});

for (const [what, prepare] of Object.entries(imports)) for (const late of [false, true]) {
    test(`no failing request costs a memory during an import: ${what}${late ? ', with a lost answer' : ''}`, async () => {
        const { t: counted, backup } = await twoChats();
        counted.requests.made = 0;
        await counted.importFile(prepare(backup));
        const { made } = counted.requests;
        for (let failing = 1; failing <= made; failing++) {
            const { t } = await twoChats();
            Object.assign(t.requests, { made: 0, failing, late });
            await t.importFile(prepare(structuredClone(backup))).catch(() => {});
            t.requests.failing = 0;
            const now = await memories(t);
            assert.deepEqual(now.other.slice(1), [3, 3]);
            assert.ok(now.main[1] === now.main[2] && now.main[1] >= 2, `after request ${failing}: ${now.main} ${t.runtime.storageError || t.runtime.lastError}`);
            assert.ok(digests(t).includes(4), `The memory with four Digests exists after request ${failing}.`);
        }
    });
}
