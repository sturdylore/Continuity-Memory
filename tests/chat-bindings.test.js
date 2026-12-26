import assert from 'node:assert/strict';
import test from 'node:test';
import { holdsNothingElse, presentBindings } from '../extension/chat-bindings.js';
import { claim, createChatLookup } from '../extension/chat-lookup.js';
import { createTavern } from './helpers/tavern.js';

const both = [true, false];
const copies = embedded => embedded ? 'with copies in chat files' : 'without copies in chat files';

/** Two characters whose chats have the same name, each with its own memory: three Digests for Zed, four for Nira. */
async function twoChatsCalledMain(options) {
    const t = createTavern(options);
    await t.addCharacter('Zed');
    await t.addCharacter('Nira');
    await t.open('Zed', 'main');
    const zed = (await t.write(13)).id;
    await t.open('Nira', 'main');
    const nira = (await t.write(17)).id;
    return { t, zed, nira };
}

// What happens while Continuity is off is not reported to it.
const unnoticed = {
    rename(t, name, from, to) {
        t.chats(name).set(to, t.chats(name).get(from));
        t.chats(name).delete(from);
    },
    remove: (t, name, file) => t.chats(name).delete(file),
};

async function assertMemory(t, name, file, id, digests) {
    const world = await t.open(name, file);
    assert.equal(world?.id, id, `${name}’s “${file}” has its own memory. ${t.runtime.lastError || t.runtime.storageError}`);
    assert.deepEqual(t.fitting(), [digests, digests], `Everything in the memory of ${name}’s “${file}” comes from that chat.`);
    assert.equal(JSON.stringify(world).includes(t.chatKey()), digests > 0);
    if (t.settings.embedMemoryInChat) assert.equal(t.chats(name).get(file).metadata.continuityMemory.world.id, id);
}

for (const embedMemoryInChat of both) test(`chats with the same name keep their memories when a character is added, ${copies(embedMemoryInChat)}`, async () => {
    const { t, zed, nira } = await twoChatsCalledMain({ embedMemoryInChat });
    // Nira’s chat is open. SillyTavern loads it again at its new place.
    await t.addCharacter('Aaron', 0);
    assert.equal(t.runtime.world.id, nira);
    await t.write(4);
    assert.deepEqual(t.fitting(), [5, 5]);
    await assertMemory(t, 'Zed', 'main', zed, 3);
    await t.write(4);
    await assertMemory(t, 'Nira', 'main', nira, 5);
    await assertMemory(t, 'Zed', 'main', zed, 4);
    assert.equal(t.stored.size, 2);
});

for (const embedMemoryInChat of both) test(`a chat without a memory does not get the one of a chat with the same name, ${copies(embedMemoryInChat)}`, async () => {
    const t = createTavern({ embedMemoryInChat });
    await t.addCharacter('Nira');
    await t.addCharacter('Zed');
    await t.open('Zed', 'main');
    const zed = (await t.write(13)).id;
    t.close();
    await t.addCharacter('Aaron', 0);
    t.chats('Nira').set('main', { messages: [{ name: 'Narrator', mes: 'Hello from Nira.' }], metadata: {} });
    assert.equal(await t.open('Nira', 'main'), null);
    assert.equal(t.chats('Nira').get('main').metadata.continuityMemory, undefined);
    const nira = await t.write(8);
    assert.notEqual(nira.id, zed);
    assert.equal(nira.name, 'Nira · main');
    await assertMemory(t, 'Zed', 'main', zed, 3);
    await assertMemory(t, 'Nira', 'main', nira.id, 2);
});

test('a memory that is still empty is not filled from a chat of another character', async () => {
    const t = createTavern();
    await t.addCharacter('Nira');
    await t.addCharacter('Zed');
    await t.open('Zed', 'main');
    const zed = (await t.write(3)).id;
    t.close();
    await t.addCharacter('Aaron', 0);
    await t.open('Nira', 'main');
    const nira = await t.write(9);
    assert.notEqual(nira.id, zed);
    assert.equal(t.stored.get(zed).extractions.length, 0);
});

for (const revision of [0, 3]) test(`an empty memory that a deleted character left behind does not hide a chat’s own, ${revision ? 'erased' : 'never filled'}`, async () => {
    const { t, zed, nira } = await twoChatsCalledMain({ embedMemoryInChat: false });
    t.stored.set(zed, { id: zed, name: 'Zed · main', revision, updatedAt: '2999-01-01T00:00:00.000Z', extractions: [], sources: {}, facts: [] });
    await t.open('Nira', 'main');
    await t.deleteCharacter('Zed');
    await assertMemory(t, 'Nira', 'main', nira, 4);
    await t.settle();
    await assertMemory(t, 'Nira', 'main', nira, 4);
});

test('an erased memory stays erased, even if an older copy of it was left behind', async () => {
    for (const name of ['Nira · main', 'Former name · main']) {
        const { t, nira } = await twoChatsCalledMain({ embedMemoryInChat: false });
        const older = { ...structuredClone(t.stored.get(nira)), name };
        t.stored.set('older', { ...older, id: 'older', updatedAt: '2000-01-01T00:00:00.000Z' });
        t.settings.chatWorlds['character:9:chat:main'] = 'older';
        t.stored.set(nira, { ...older, revision: older.revision + 1, extractions: [], sources: {}, facts: [] });
        assert.equal((await t.open('Nira', 'main'))?.id, nira);
        assert.deepEqual(t.fitting(), [0, 0]);
    }
});

for (const embedMemoryInChat of both) for (const change of ['continued', 'edited', 'shortened']) {
    test(`an older copy at a former place does not replace the memory of a chat that was ${change} since, ${copies(embedMemoryInChat)}`, async () => {
        const t = createTavern({ embedMemoryInChat });
        await t.addCharacter('Zed');
        await t.addCharacter('Nira');
        await t.open('Nira', 'first');
        const { id } = await t.write(17);
        // From here on, the names of the memories do not tell which chat they belong to.
        await t.rename('Nira', 'first', 'main');
        const older = { ...structuredClone(t.stored.get(id)), id: 'older', updatedAt: '2000-01-01T00:00:00.000Z' };
        await t.addCharacter('Aaron', 0);
        if (change !== 'continued') {
            t.edit(messages => { if (change === 'edited') messages[6].mes += ' She smiled.'; else messages.length = 6; });
            const { name, revision, updatedAt } = t.stored.get(id);
            t.stored.set(id, { id, name, revision, updatedAt, extractions: [], sources: {}, facts: [] });
            t.runtime.world = structuredClone(t.stored.get(id));
        }
        await t.write(20, { topic: 'Later' });
        const digests = t.fitting();
        assert.ok(digests[0] > 4);
        t.stored.set('older', older);
        t.settings.chatWorlds = { 'character:1:chat:main': 'older', 'character:2:chat:main': id };
        await t.deleteCharacter('Aaron');
        assert.equal(t.chatKey(), 'character:1:chat:main');
        assert.equal(t.runtime.world?.id, id);
        assert.deepEqual(t.fitting(), digests);
        assert.deepEqual(t.stored.get('older'), older);
        assert.ok(Object.values(t.settings.chatWorlds).includes('older'), 'It is still known.');
    });
}

for (const embedMemoryInChat of both) for (const continued of embedMemoryInChat ? both : [true]) {
    test(`a new branch with the name of a deleted one starts from its parent’s Digests, ${continued ? 'even if that had gone on' : 'not from fewer'}, ${copies(embedMemoryInChat)}`, async () => {
        const t = createTavern({ embedMemoryInChat });
        await t.addCharacter('Nira');
        await t.open('Nira', 'main');
        await t.write(9);
        t.checkpoint('branch');
        await t.open('Nira', 'branch');
        if (continued) await t.write(8, { topic: 'Another way' });
        const left = structuredClone(t.stored.get(t.runtime.world.id));
        unnoticed.remove(t, 'Nira', 'branch');
        await t.open('Nira', 'main');
        await t.write(16);
        await t.write(2, { digest: false });
        t.checkpoint('branch');
        await t.open('Nira', 'branch');
        assert.notEqual(t.runtime.world.id, left.id);
        assert.deepEqual(t.fitting(), [6, 6]);
        assert.deepEqual(t.stored.get(left.id), left);
        // It stays the branch's own, also at another place.
        const { id } = t.runtime.world;
        for (let time = 0; time < 2; time++) {
            await t.addCharacter(`Aaron ${time}`, 0);
            assert.equal(t.runtime.world.id, id);
            assert.deepEqual(t.fitting(), [6, 6]);
        }
    });
}

for (const embedMemoryInChat of both) for (const reused of both) {
    test(`a chat that was renamed unnoticed finds its memory again${reused ? ', even if another one has its former name now' : ''}, ${copies(embedMemoryInChat)}`, async () => {
        const t = createTavern({ embedMemoryInChat });
        await t.addCharacter('Nira');
        await t.open('Nira', 'story');
        const { id } = await t.write(17);
        t.close();
        unnoticed.rename(t, 'Nira', 'story', 'tale');
        await t.addCharacter('Aaron', 0);
        if (reused) {
            await t.open('Nira', 'story');
            await t.write(9, { topic: 'Something else' });
        }
        await assertMemory(t, 'Nira', 'tale', id, 4);
        if (reused) assert.notEqual((await t.open('Nira', 'story')).id, id);
        assert.deepEqual(t.fitting(), reused ? [2, 2] : [4, 4]);
    });
}

for (const embedMemoryInChat of both) test(`a new branch with the former name of a chat does not keep it from its memory, ${copies(embedMemoryInChat)}`, async () => {
    const t = createTavern({ embedMemoryInChat });
    await t.addCharacter('Nira');
    await t.open('Nira', 'main');
    await t.write(11);
    t.checkpoint('story');
    await t.open('Nira', 'story');
    const { id } = await t.write(8, { topic: 'Another way' });
    t.close();
    unnoticed.rename(t, 'Nira', 'story', 'tale');
    await t.addCharacter('Aaron', 0);
    await t.open('Nira', 'main');
    t.checkpoint('story');
    await t.open('Nira', 'story');
    const branch = await t.write(4, { topic: 'A third way' });
    assert.notEqual(branch.id, id);
    await assertMemory(t, 'Nira', 'tale', id, 4);
    await assertMemory(t, 'Nira', 'story', branch.id, 3);
});

test('a new branch does not take over the memory of a chat that had its name, even if its parent’s is still empty', async () => {
    const t = createTavern();
    await t.addCharacter('Nira');
    await t.open('Nira', 'first');
    await t.write(5);
    t.checkpoint('story');
    await t.open('Nira', 'story');
    const { id } = await t.write(12, { topic: 'Another way' });
    const stored = structuredClone(t.stored.get(id)), digests = t.fitting();
    await t.open('Nira', 'first');
    t.edit(messages => { messages.length = 4; });
    await t.open('Nira', 'main');
    t.edit(messages => messages.push(...structuredClone(t.chats('Nira').get('first').messages)));
    await t.scope.ensureCurrentChatMemory(true);
    unnoticed.rename(t, 'Nira', 'story', 'tale');
    t.checkpoint('story');
    await t.open('Nira', 'story');
    assert.notEqual(t.runtime.world?.id, id);
    assert.deepEqual(t.stored.get(id), stored);
    await assertMemory(t, 'Nira', 'tale', id, digests[0]);
});

for (const embedMemoryInChat of both) test(`a checkpoint that got the name of its deleted original starts from its Digests, ${copies(embedMemoryInChat)}`, async () => {
    const t = createTavern({ embedMemoryInChat });
    await t.addCharacter('Nira');
    await t.open('Nira', 'story');
    const { id } = await t.write(17);
    t.checkpoint('checkpoint', 14);
    const stored = structuredClone(t.stored.get(id));
    t.close();
    unnoticed.remove(t, 'Nira', 'story');
    await t.rename('Nira', 'checkpoint', 'story');
    await t.addCharacter('Aaron', 0);
    await t.open('Nira', 'story');
    assert.equal(t.runtime.storageError, '');
    assert.deepEqual(t.fitting(), [3, 3]);
    assert.notEqual(t.runtime.world.id, id);
    assert.deepEqual(t.stored.get(id), stored);
});

test('a binding that another character left behind does not count as a memory of the chat that is there now', async () => {
    const t = createTavern({ embedMemoryInChat: false });
    await t.addCharacter('Zed');
    await t.addCharacter('Nira');
    await t.open('Nira', 'story');
    await t.write(13);
    await t.open('Zed', 'story');
    const { id } = await t.write(17);
    await t.write(2, { digest: false });
    t.checkpoint('checkpoint');
    t.close();
    // Zed’s chat is now where Nira’s was.
    await t.addCharacter('Aaron', 0);
    await t.open('Zed', 'checkpoint');
    const copy = t.runtime.world.id;
    assert.notEqual(copy, id);
    await assertMemory(t, 'Zed', 'story', id, 4);
    await assertMemory(t, 'Zed', 'checkpoint', copy, 4);
});

test('without a copy in its file, a branch only gets a copy of a memory that does not fit completely', async () => {
    const t = createTavern({ embedMemoryInChat: false });
    await t.addCharacter('Nira');
    await t.open('Nira', 'main');
    await t.write(11);
    t.checkpoint('branch');
    await t.open('Nira', 'branch');
    const { id } = await t.write(12, { topic: 'Another way' });
    const stored = structuredClone(t.stored.get(id));
    t.edit(messages => { messages.length = 19; });
    t.close();
    await t.addCharacter('Aaron', 0);
    await t.open('Nira', 'branch');
    assert.notEqual(t.runtime.world.id, id);
    assert.deepEqual(t.fitting(), [4, 4]);
    assert.deepEqual(t.stored.get(id), stored);
});

test('without a copy in its file, a branch keeps its memory when an early message is edited', async () => {
    const t = createTavern({ embedMemoryInChat: false });
    await t.addCharacter('Nira');
    await t.open('Nira', 'main');
    await t.write(17);
    t.checkpoint('branch', 14);
    await t.open('Nira', 'branch');
    const { id } = t.runtime.world, digests = t.fitting()[1];
    assert.ok(digests < 4, 'Its parent’s memory covers more of its messages.');
    t.edit(messages => { messages[2].mes += ' She smiled.'; });
    for (const name of ['Aaron', 'Berta']) {
        assert.equal((await t.open('Nira', 'branch'))?.id, id);
        assert.deepEqual(t.fitting(), [digests - 1, digests]);
        await t.addCharacter(name, 0);
    }
    assert.equal(t.stored.size, 2);
});

test('an empty memory of a branch is not exchanged for one that another chat with its name left behind', async () => {
    const t = createTavern({ embedMemoryInChat: false });
    await t.addCharacter('Nira');
    await t.open('Nira', 'main');
    await t.write(9);
    t.checkpoint('branch');
    await t.open('Nira', 'branch');
    const { id } = await t.write(8, { topic: 'Another way' });
    t.close();
    unnoticed.rename(t, 'Nira', 'branch', 'tale');
    await t.open('Nira', 'main');
    await t.write(8);
    t.checkpoint('branch');
    const left = structuredClone(t.stored.get(id));
    t.stored.set('empty', { ...structuredClone(left), id: 'empty', revision: 0, extractions: [], sources: {}, facts: [] });
    await t.addCharacter('Aaron', 0);
    t.settings.chatWorlds['character:1:chat:branch'] = 'empty';
    for (let time = 0; time < 2; time++) {
        assert.equal((await t.open('Nira', 'branch'))?.id, 'empty');
        assert.deepEqual(t.stored.get(id), left);
        assert.equal(t.stored.size, 3);
    }
});

for (const embedMemoryInChat of both) test(`the chats of a renamed character keep their memories, ${copies(embedMemoryInChat)}`, async () => {
    const t = createTavern({ embedMemoryInChat }), speaker = 'Nira', memories = {};
    for (const name of ['Mara', 'Nira', 'Zed']) await t.addCharacter(name);
    await t.open('Zed', 'main');
    memories.Zed = (await t.write(9)).id;
    await t.open('Nira', 'main');
    memories.main = (await t.write(17, { speaker })).id;
    t.checkpoint('branch', 13);
    await t.open('Nira', 'branch');
    memories.branch = (await t.write(6, { topic: 'Another way', speaker })).id;
    await t.open('Nira', 'main');
    await t.renameCharacter('Nira', 'Aya', 0);
    // Now both sides of the conversation have another name than when its Digests were made.
    for (const { messages } of t.chats('Aya').values()) for (const message of messages) if (message.is_user) message.name = 'Me';
    for (const name of ['Berta', 'Cleo']) {
        for (const file of ['main', 'branch', 'main']) {
            assert.equal((await t.open('Aya', file))?.id, memories[file], `“${file}” has its own memory.`);
            assert.equal(t.runtime.world.extractions.length, 4);
        }
        assert.equal((await t.open('Zed', 'main'))?.id, memories.Zed);
        assert.equal(t.stored.size, 3);
        await t.addCharacter(name, 0);
    }
});

for (const change of ['', 'edited', 'shortened']) test(`a chat that came from another install${change && ` and was ${change}`} keeps what was added to its memory since`, async () => {
    const before = createTavern(), t = createTavern({ year: 2027 });
    await before.addCharacter('Nira');
    await before.open('Nira', 'main');
    for (let part = 0; part < 4; part++) await before.write(4);
    const { id, revision } = await before.write(1);
    await t.addCharacter('Nira');
    t.chats('Nira').set('main', structuredClone(before.chats('Nira').get('main')));
    await assertMemory(t, 'Nira', 'main', id, 4);
    await t.write(8, { topic: 'Later' });
    assert.ok(t.runtime.world.revision < revision);
    assert.equal(t.chats('Nira').get('main').metadata.continuityMemory.world.extractions.length, 6);
    // The state that versions without this left behind.
    t.edit((messages, metadata) => {
        metadata.continuityMemory = structuredClone(before.chats('Nira').get('main').metadata.continuityMemory);
        if (change === 'edited') messages[2].mes += ' She smiled.';
        if (change === 'shortened') messages.length = 23;
    });
    await t.addCharacter('Aaron', 0);
    assert.equal(t.runtime.world?.id, id);
    assert.deepEqual(t.fitting(), [change ? 5 : 6, 6]);
    assert.equal(t.stored.size, 1);
});

test('the copy in a chat file is used if the memory it names is not stored, rather than an older one', async () => {
    const t = createTavern();
    await t.addCharacter('Zed');
    await t.addCharacter('Nira');
    await t.open('Nira', 'main');
    const { id } = await t.write(9);
    const older = { ...structuredClone(t.stored.get(id)), id: 'older', updatedAt: '2000-01-01T00:00:00.000Z' };
    await t.addCharacter('Aaron', 0);
    await t.write(8);
    t.stored.delete(id);
    t.stored.set('older', older);
    t.settings.chatWorlds = { 'character:1:chat:main': 'older', 'character:2:chat:main': id };
    await t.deleteCharacter('Aaron');
    assert.equal(t.runtime.world?.id, id);
    assert.deepEqual(t.fitting(), [4, 4]);
    assert.deepEqual(t.stored.get('older'), older);
});

test('without a copy in its file, a chat that was renamed unnoticed only gets a memory that fits completely', async () => {
    const t = createTavern({ embedMemoryInChat: false });
    await t.addCharacter('Nira');
    await t.open('Nira', 'story');
    const { id } = await t.write(17);
    t.checkpoint('sibling', 7);
    delete t.chats('Nira').get('sibling').metadata.main_chat;
    t.close();
    unnoticed.remove(t, 'Nira', 'story');
    assert.equal(await t.open('Nira', 'sibling'), null);
    assert.equal(t.stored.get(id).extractions.length, 4);
});

test('a chat that was renamed and edited unnoticed keeps the memory that its file names', async () => {
    const t = createTavern();
    await t.addCharacter('Nira');
    await t.open('Nira', 'story');
    const { id } = await t.write(17);
    t.edit(messages => { messages[13].mes += ' She smiled.'; });
    t.close();
    unnoticed.rename(t, 'Nira', 'story', 'tale');
    assert.equal((await t.open('Nira', 'tale'))?.id, id);
    assert.deepEqual(t.fitting(), [3, 4]);
});

for (const embedMemoryInChat of both) test(`renamed chats and branches are found after a character was added, ${copies(embedMemoryInChat)}`, async () => {
    const t = createTavern({ embedMemoryInChat });
    await t.addCharacter('Nira');
    await t.open('Nira', 'first');
    const original = (await t.write(17)).id;
    t.checkpoint('branch', 14);
    const branch = (await t.open('Nira', 'branch')).id;
    assert.notEqual(branch, original);
    assert.deepEqual(t.fitting(), [3, 3]);
    await t.rename('Nira', 'first', 'renamed');
    await t.addCharacter('Aaron', 0);
    await assertMemory(t, 'Nira', 'branch', branch, 3);
    await assertMemory(t, 'Nira', 'renamed', original, 4);
    assert.equal(t.stored.size, 2, 'Nothing was copied.');
});

for (const embedMemoryInChat of both) for (const opened of both) {
    test(`renaming ${opened ? 'the open chat' : 'a closed chat'} after a character was added moves its own memory, ${copies(embedMemoryInChat)}`, async () => {
        const { t, zed, nira } = await twoChatsCalledMain({ embedMemoryInChat });
        t.close();
        await t.addCharacter('Aaron', 0);
        // The place that Zed has now still leads to Nira’s memory.
        if (opened) await t.open('Zed', 'main');
        await t.rename('Zed', 'main', 'mountain');
        assert.equal(t.runtime.lastError, '');
        await assertMemory(t, 'Nira', 'main', nira, 4);
        await assertMemory(t, 'Zed', 'mountain', zed, 3);
        assert.equal(t.stored.size, 2);
    });
}

test('a chat that was edited without Continuity keeps its memory through a rename', async () => {
    const t = createTavern();
    await t.addCharacter('Nira');
    await t.open('Nira', 'main');
    const id = (await t.write(17)).id;
    t.edit(messages => { messages[9].mes += ' She changed her mind.'; });
    await t.rename('Nira', 'main', 'renamed');
    assert.equal(t.runtime.world.id, id);
    assert.deepEqual(t.fitting(), [3, 4], 'The changed Digest is repaired like after any other edit.');
    assert.equal(JSON.stringify(t.runtime.world).includes(':chat:main'), false);
    assert.equal(t.stored.size, 1, 'A copy made in between is gone again.');
});

for (const embedMemoryInChat of both) test(`a chat whose memory still has its former name inside is not locked out by a new chat with that name, ${copies(embedMemoryInChat)}`, async () => {
    const t = createTavern({ embedMemoryInChat });
    await t.addCharacter('Nira');
    await t.open('Nira', 'story');
    const { id } = await t.write(17);
    const save = t.scope.api.saveWorld;
    t.scope.api.saveWorld = async () => { throw Object.assign(new Error('Offline'), { status: 503 }); };
    t.close();
    await t.rename('Nira', 'story', 'main');
    t.scope.api.saveWorld = save;
    assert.deepEqual(Object.keys(t.stored.get(id).sources), ['character:0:chat:story']);
    // Shortened since, so that not all of the memory fits any more.
    t.chats('Nira').get('main').messages.length = 13;
    t.chats('Nira').set('story', structuredClone(t.chats('Nira').get('main')));
    assert.equal((await t.open('Nira', 'main'))?.id, id);
    assert.equal(t.runtime.storageError, '');
    assert.deepEqual(Object.keys(t.stored.get(id).sources), ['character:0:chat:main']);
    assert.deepEqual(t.fitting(), [3, 4]);
});

test('what a rename replaces is only deleted when the chat’s own memory holds all of it', async () => {
    const t = createTavern();
    await t.addCharacter('Nira');
    await t.open('Nira', 'main');
    const id = (await t.write(17)).id;
    t.close();
    const chats = t.chats('Nira');
    chats.set('renamed', chats.get('main'));
    chats.delete('main');
    // Opened under its new name before SillyTavern reported it, and corrected there.
    const other = { ...structuredClone(t.stored.get(id)), id: 'other', corrections: [{ id: 'by-hand' }] };
    t.stored.set('other', other);
    t.settings.chatWorlds['character:0:chat:renamed'] = 'other';
    await t.scope.onChatRenamed({ avatarId: 'Nira.png', oldFileName: 'main', newFileName: 'renamed' });
    assert.equal(t.settings.chatWorlds['character:0:chat:renamed'], id);
    assert.deepEqual(t.stored.get('other').corrections, [{ id: 'by-hand' }]);
    assert.equal(holdsNothingElse({ ...other, corrections: [] }, t.stored.get(id)), true);
    assert.equal(holdsNothingElse(other, t.stored.get(id)), false);
    assert.equal(holdsNothingElse({ ...other, corrections: [], continuation: {} }, t.stored.get(id)), false);
});

test('a rename that does not tell the character only moves an unambiguous binding', async () => {
    const { t, zed, nira } = await twoChatsCalledMain();
    const unnamed = { avatarId: undefined };
    t.close();
    await t.rename('Nira', 'main', 'renamed', unnamed);
    assert.match(t.runtime.lastError, /Could not identify which renamed chat/u);
    // Opening it finds its memory by content. The one that is left is not touched.
    await assertMemory(t, 'Nira', 'renamed', nira, 4);
    await t.rename('Nira', 'renamed', 'main', unnamed);
    await t.rename('Nira', 'main', 'other', unnamed);
    assert.deepEqual({ ...t.settings.chatWorlds }, { 'character:0:chat:main': zed, 'character:1:chat:other': nira });
    t.close();
    await t.rename('Nira', 'other', 'last', unnamed);
    assert.deepEqual({ ...t.settings.chatWorlds }, { 'character:0:chat:main': zed, 'character:1:chat:last': nira });
});

for (const moved of both) test(`deleting a chat only takes its own memory with it${moved ? ', wherever the others are now' : ''}`, async () => {
    const { t, zed, nira } = await twoChatsCalledMain();
    t.close();
    if (moved) await t.addCharacter('Aaron', 0);
    await t.deleteChat('Zed', 'main');
    await t.settle();
    assert.deepEqual([...t.stored.keys()], [nira]);
    await assertMemory(t, 'Nira', 'main', nira, 4);
    assert.equal(Object.values(t.settings.chatWorlds).includes(zed), false);
});

for (const embedMemoryInChat of both) for (const branch of both) {
    test(`deleting a chat spares the memory of one that had its name before, ${branch ? 'at another place' : 'set aside since'}, ${copies(embedMemoryInChat)}`, async () => {
        const t = createTavern({ embedMemoryInChat });
        await t.addCharacter('Nira');
        await t.open('Nira', 'main');
        await t.write(9);
        await t.open('Nira', 'story');
        const { id } = await t.write(17);
        t.close();
        unnoticed.rename(t, 'Nira', 'story', 'tale');
        await t.addCharacter('Aaron', 0);
        if (branch) {
            await t.open('Nira', 'main');
            t.checkpoint('story');
            await t.open('Nira', 'story');
        } else {
            await t.open('Nira', 'story');
            await t.write(9, { topic: 'Something else' });
        }
        const other = t.runtime.world.id;
        assert.notEqual(other, id);
        await t.open('Nira', 'main');
        await t.deleteChat('Nira', 'story');
        await t.settle();
        assert.equal(t.stored.has(other), false);
        assert.equal(t.stored.has(id), true);
        await assertMemory(t, 'Nira', 'tale', id, 4);
    });
}

for (const selected of both) test(`a binding without a memory does not hold up the cleanup of a deleted chat, ${selected ? 'with its character selected' : 'from the start page'}`, async () => {
    const { t, zed, nira } = await twoChatsCalledMain();
    await t.addCharacter('Aaron', 0);
    t.settings.chatWorlds = { 'character:0:chat:main': zed, 'character:1:chat:main': nira, 'character:7:chat:main': 'gone' };
    if (selected) await t.open('Nira', 'other');
    await t.deleteChat('Nira', 'main');
    await t.settle();
    assert.deepEqual([...t.stored.keys()], [zed]);
    assert.deepEqual(Object.values(t.settings.chatWorlds), [zed]);
});

for (const selected of both) test(`deleting a chat spares another character’s memory with the same name, ${selected ? 'with its character selected' : 'from the start page'}`, async () => {
    const { t, zed, nira } = await twoChatsCalledMain({ embedMemoryInChat: false });
    unnoticed.rename(t, 'Nira', 'main', 'tale');
    if (selected) await t.open('Zed', 'other');
    await t.deleteChat('Zed', 'main');
    await t.settle();
    // From the start page SillyTavern does not tell whose chat it was, and it could be either.
    assert.equal(t.stored.has(zed), !selected);
    await assertMemory(t, 'Nira', 'tale', nira, 4);
});

test('if SillyTavern does not answer after a deletion, it is asked again', async () => {
    const { t, zed, nira } = await twoChatsCalledMain();
    await t.deleteChat('Nira', 'main');
    Object.assign(t.requests, { made: 0, failing: 1 });
    await t.settle();
    assert.equal(t.stored.has(nira), true);
    await t.settle();
    assert.deepEqual([...t.stored.keys()], [zed]);
    assert.equal(t.runtime.lastError, '');
    // If it never does, the memory is kept, and the user is told.
    const lookup = t.scope.createChatLookup;
    t.scope.createChatLookup = context => createChatLookup(context, async () => { throw new Error('Offline'); });
    await t.deleteChat('Zed', 'main');
    for (let time = 0; time < 5; time++) {
        assert.equal(t.runtime.lastError, '');
        await t.settle();
    }
    assert.match(t.runtime.lastError, /“main” was kept/u);
    t.scope.createChatLookup = lookup;
    await t.settle();
    assert.equal(t.stored.has(zed), true);
});

test('deleting a chat that never had a memory does not delete another one', async () => {
    const t = createTavern();
    await t.addCharacter('Nira');
    await t.addCharacter('Zed');
    await t.open('Nira', 'main');
    const nira = (await t.write(17)).id;
    t.settings.enabled = false;
    await t.open('Zed', 'main');
    t.edit(messages => messages.push({ name: 'Narrator', mes: 'Hello from Zed.' }));
    t.settings.enabled = true;
    t.close();
    await t.deleteChat('Zed', 'main');
    await t.settle();
    await assertMemory(t, 'Nira', 'main', nira, 4);
});

test('deleting a character does not wait for the cleanup, and looks at the other characters once', async () => {
    const t = createTavern();
    for (const name of ['Nira', 'Zed', 'Olga']) await t.addCharacter(name);
    await t.open('Nira', 'chat 0');
    const kept = (await t.write(9)).id;
    for (let number = 0; number < 5; number++) { await t.open('Zed', `chat ${number}`); await t.write(9); }
    t.close();
    t.requests.made = 0;
    await t.deleteCharacter('Zed');
    assert.equal(t.requests.made, 0);
    const lists = [];
    const { characters } = t.getContext();
    t.scope.createChatLookup = context => createChatLookup(context, (url, options) => { if (url.endsWith('/chats')) lists.push(options.body); return t.fetchFn(url, options); });
    await t.settle();
    assert.equal(lists.length, characters.length);
    assert.deepEqual([...t.stored.keys()], [kept]);
});

test('a memory is kept while it is not known whether another chat uses it', async () => {
    const { t, zed, nira } = await twoChatsCalledMain();
    t.close();
    const chats = t.chats('Nira');
    t.scope.createChatLookup = context => createChatLookup(context, async (url, options) => {
        if (url === '/api/characters/chats' && options.body.includes('Nira')) return { ok: true, status: 200, json: async () => ({ error: true }) };
        return await t.fetchFn(url, options);
    });
    assert.ok(t.characters[1].chat_size);
    await t.deleteChat('Zed', 'main');
    await t.settle();
    assert.deepEqual([...t.stored.keys()].sort(), [zed, nira].sort());
    assert.ok(chats.has('main'));
});

test('a memory that another chat uses, or that continues another story, is only let go', async () => {
    const t = createTavern();
    await t.addCharacter('Nira');
    await t.open('Nira', 'main');
    const id = (await t.write(9)).id;
    t.checkpoint('other');
    t.close();
    t.settings.chatWorlds['character:0:chat:other'] = id;
    await t.deleteChat('Nira', 'main');
    await t.settle();
    assert.deepEqual({ ...t.settings.chatWorlds }, { 'character:0:chat:other': id });
    assert.ok(t.stored.has(id));
    t.stored.get(id).continuation = { originWorldId: 'origin' };
    await t.deleteChat('Nira', 'other');
    await t.settle();
    assert.deepEqual({ ...t.settings.chatWorlds }, {});
    assert.ok(t.stored.has(id));
});

test('a group chat takes its memory with it, unless deleting it failed', async () => {
    const t = createTavern();
    await t.openGroup('42', 'group chat');
    const id = (await t.write(9)).id;
    await t.scope.onChatDeleted('group chat', 'group');
    await t.settle();
    assert.ok(t.stored.has(id));
    await t.deleteGroupChat('group chat');
    await t.settle();
    assert.equal(t.stored.size, 0);
    assert.deepEqual({ ...t.settings.chatWorlds }, {});
});

test('a checkpoint keeps its memory when the original chat is deleted before it was ever opened', async () => {
    const t = createTavern();
    await t.addCharacter('Nira');
    await t.open('Nira', 'main');
    await t.write(17);
    t.checkpoint('checkpoint', 14);
    t.close();
    await t.deleteChat('Nira', 'main');
    await t.settle();
    assert.equal(t.stored.size, 0);
    await t.open('Nira', 'checkpoint');
    assert.deepEqual(t.fitting(), [3, 3]);
});

for (const embedMemoryInChat of both) test(`a checkpoint opened after a character was added starts from its parent’s Digests, ${copies(embedMemoryInChat)}`, async () => {
    const { t, zed, nira } = await twoChatsCalledMain({ embedMemoryInChat });
    await t.open('Zed', 'main');
    t.checkpoint('checkpoint', 10);
    t.close();
    await t.addCharacter('Aaron', 0);
    const { id } = await t.open('Zed', 'checkpoint');
    assert.ok(id !== zed && id !== nira);
    assert.deepEqual(t.fitting(), [2, 2]);
    await assertMemory(t, 'Zed', 'main', zed, 3);
    await assertMemory(t, 'Nira', 'main', nira, 4);
});

test('a chat keeps its memory when its first message is deleted, a new chat with its old name does not get it', async () => {
    const t = createTavern();
    await t.addCharacter('Nira');
    await t.open('Nira', 'main');
    const id = (await t.write(17)).id;
    t.edit(messages => messages.shift());
    await t.addCharacter('Aaron', 0);
    assert.equal(t.runtime.world.id, id);
    // Renamed while Continuity was off.
    t.close();
    t.chats('Nira').set('renamed', t.chats('Nira').get('main'));
    t.chats('Nira').set('main', { messages: [{ name: 'Narrator', mes: 'Hello again.' }], metadata: {} });
    assert.equal(await t.open('Nira', 'main'), null);
    assert.equal(t.stored.get(id).extractions.length, 4);
    assert.ok(Object.values(t.settings.chatWorlds).includes(id), 'It is still known.');
});

test('a memory that was attached on purpose stays attached', async () => {
    const { t, zed, nira } = await twoChatsCalledMain();
    t.edit((messages, metadata) => {
        delete metadata.continuityMemory;
        metadata.continuityAttachmentHistory = { version: 1, chatId: 'main', ownerKind: 'character', activeId: zed, previous: { id: nira, name: 'Nira · main', revision: 1 } };
    });
    t.settings.chatWorlds[t.chatKey()] = zed;
    t.runtime.world = null;
    t.scope.loadingBoundWorld = null;
    assert.equal((await t.scope.loadBoundWorld()).id, zed);
});

test('a second binding only makes a memory a shared one while its chat exists', async () => {
    const { t, nira } = await twoChatsCalledMain();
    await t.addCharacter('Aaron', 0);
    assert.deepEqual(Object.keys(t.settings.chatWorlds).filter(key => t.settings.chatWorlds[key] === nira).length, 2);
    assert.equal(await t.scope.worldIsSharedElsewhere(nira), false);
    t.checkpoint('copy');
    t.settings.chatWorlds['character:2:chat:copy'] = nira;
    assert.equal(await t.scope.worldIsSharedElsewhere(nira), true);
    t.requests.failing = t.requests.made + 1;
    assert.equal(await t.scope.worldIsSharedElsewhere(nira), true);
});

test('a memory that is loaded twice at once moves to its new place once', async () => {
    const { t, nira } = await twoChatsCalledMain();
    t.close();
    await t.addCharacter('Aaron', 0);
    await t.open('Nira', 'main');
    t.stored.set(nira, JSON.parse(JSON.stringify(t.stored.get(nira)).replaceAll('character:2:chat:main', 'character:1:chat:main')));
    t.runtime.world = null;
    const { revision } = t.stored.get(nira);
    const loaded = await Promise.all([t.scope.loadBoundWorld(), t.scope.loadBoundWorld()]);
    assert.deepEqual(loaded.map(world => world.revision), [revision + 1, revision + 1]);
    assert.deepEqual(Object.keys(t.stored.get(nira).sources), ['character:2:chat:main']);
});

test('opening a chat again while it is still being opened does not leave it without its memory', async () => {
    // The character has a new name, a message was edited, and there is a second
    // memory. SillyTavern has to be asked whose memory it is.
    const moved = async () => {
        const { t, nira } = await twoChatsCalledMain();
        t.edit((messages, metadata) => { messages[13].mes += ' She smiled.'; delete metadata.continuityMemory; });
        t.stored.get(nira).name = 'Former name · main';
        const older = structuredClone(t.stored.get(nira));
        Object.values(older.sources)[0].processedMessages.length = 8;
        t.stored.set('older', { ...older, id: 'older' });
        t.close();
        Object.assign(t.settings.chatWorlds, { 'character:2:chat:main': nira, 'character:9:chat:main': 'older' });
        await t.addCharacter('Aaron', 0);
        // The prompt is being prepared, which loads the memory on its own.
        const opened = t.scope.onChatChanged;
        t.scope.onChatChanged = async () => {};
        await t.open('Nira', 'main');
        t.scope.onChatChanged = opened;
        t.requests.made = 0;
        return { t, nira };
    };
    const counted = (await moved()).t;
    await counted.scope.loadBoundWorld();
    assert.ok(counted.requests.made > 6, `${counted.requests.made} requests`);
    for (let request = 1; request <= counted.requests.made; request++) for (const done of both) {
        const { t, nira } = await moved();
        let again = null;
        t.requests.meanwhile = async (number, answered) => {
            if (again || number !== request || answered !== done) return;
            again = t.open('Nira', 'main');
            await new Promise(resolve => setTimeout(resolve, 5));
        };
        await t.scope.loadBoundWorld().catch(error => assert.equal(error.status, 409));
        await again;
        assert.equal(t.runtime.world?.id, nira, `opened again ${done ? 'after' : 'before'} request ${request}: ${t.runtime.storageError}`);
        assert.deepEqual(Object.keys(t.stored.get(nira).sources), ['character:2:chat:main']);
        assert.deepEqual(t.fitting(), [3, 4]);
    }
});

test('a memory that another tab has moved in the meantime is used as that tab left it', async () => {
    const { t, nira } = await twoChatsCalledMain();
    t.close();
    await t.addCharacter('Aaron', 0);
    const save = t.scope.api.saveWorld;
    t.scope.api.saveWorld = async world => {
        t.scope.api.saveWorld = save;
        t.stored.set(nira, { ...structuredClone(world), revision: world.revision + 1, note: 'other tab' });
        return await save(world);
    };
    t.settings.chatWorlds['character:2:chat:main'] = nira;
    const world = await t.open('Nira', 'main');
    assert.equal(world.note, 'other tab');
    assert.equal(t.runtime.storageError, '');
    assert.deepEqual(t.fitting(), [4, 4]);
});

test('a memory that an older version mixed from two chats can still be used, one that is only another chat’s cannot', async () => {
    const { t, zed, nira } = await twoChatsCalledMain();
    const foreign = structuredClone(Object.values(t.stored.get(zed).sources)[0]);
    t.stored.get(nira).sources['character:0:chat:elsewhere'] = foreign;
    await t.open('Nira', 'main');
    assert.match(t.runtime.storageError, /more than one source chat/u);
    assert.equal((await t.scope.ensureCurrentChatMemory(true)).id, nira);
    t.stored.get(nira).sources = { 'character:0:chat:elsewhere': foreign };
    t.stored.get(nira).name = 'Someone · else';
    await t.open('Nira', 'main');
    await assert.rejects(t.scope.ensureCurrentChatMemory(true), /different chat/u);
    assert.deepEqual(Object.keys(t.stored.get(nira).sources), ['character:0:chat:elsewhere']);
});

test('identifiers that an older version left behind are replaced when the chat is opened, even if that cannot be stored yet', async () => {
    const t = createTavern();
    await t.addCharacter('Nira');
    await t.open('Nira', 'main');
    const { id } = await t.write(9);
    t.stored.get(id).corrections = [{ id: 'edit', operations: [{ protectedThrough: { 'character:7:chat:main': 3 } }] }];
    const save = t.scope.api.saveWorld;
    t.scope.api.saveWorld = async () => { throw Object.assign(new Error('Storage is busy'), { status: 503 }); };
    const world = await t.open('Nira', 'main');
    assert.deepEqual(world.corrections[0].operations[0].protectedThrough, { 'character:0:chat:main': 3 });
    assert.equal(t.runtime.storageError, '');
    t.scope.api.saveWorld = save;
    await t.open('Nira', 'main');
    assert.equal(JSON.stringify(t.stored.get(id)).includes('character:7'), false);
});

test('the storage review only lists what a chat has replaced with something better', async () => {
    const { t, zed, nira } = await twoChatsCalledMain();
    await t.addCharacter('Aaron', 0);
    const review = () => presentBindings({ settings: t.settings, api: t.scope.api, lookup: t.scope.createChatLookup(t.getContext()) });
    // Zed’s chat was not opened since. Its memory only has a former place.
    assert.deepEqual(new Set(Object.values(await review())), new Set([zed, nira]));
    await t.open('Zed', 'main');
    const older = { ...structuredClone(t.stored.get(nira)), id: 'older' };
    older.extractions = older.extractions.slice(0, 2);
    older.sources = { 'character:1:chat:main': { processedMessages: Object.values(older.sources)[0].processedMessages.slice(0, 8) } };
    t.stored.set('older', older);
    t.settings.chatWorlds['character:9:chat:main'] = 'older';
    assert.deepEqual(new Set(Object.values(await review())), new Set([zed, nira]));
    t.stored.get(nira).sources = {};
    assert.ok(Object.values(await review()).includes('older'));
});

test('the storage review lists a memory that was set aside once no chat can claim it', async () => {
    const { t, zed, nira } = await twoChatsCalledMain();
    const review = async () => Object.values(await presentBindings({ settings: t.settings, api: t.scope.api, lookup: t.scope.createChatLookup(t.getContext()) }));
    t.settings.chatWorlds = { 'character:0:chat:main': zed, 'character:moved:chat:main': nira };
    assert.deepEqual(await review(), [zed, nira]);
    unnoticed.remove(t, 'Nira', 'main');
    assert.deepEqual(await review(), [zed], 'Zed’s chat has one that fits it.');
    unnoticed.remove(t, 'Zed', 'main');
    assert.deepEqual(await review(), [zed]);
});

// Whatever fails, at whatever moment: once the requests work again, every chat
// has its own memory with everything that was in it.
const changes = {
    'a character is added': async t => {
        await t.addCharacter('Aaron', 0);
        for (const name of ['Zed', 'Nira']) { await t.open(name, 'main'); }
        return { Zed: ['main', 3], Nira: ['main', 4] };
    },
    'a chat is renamed': async t => {
        await t.addCharacter('Aaron', 0);
        await t.rename('Nira', 'main', 'renamed');
        return { Zed: ['main', 3], Nira: ['renamed', 4] };
    },
    'a chat is deleted': async t => {
        t.close();
        await t.addCharacter('Aaron', 0);
        await t.deleteChat('Zed', 'main');
        await t.settle();
        return { Nira: ['main', 4] };
    },
    'a character is deleted': async t => {
        await t.deleteCharacter('Zed');
        await t.settle();
        return { Nira: ['main', 4] };
    },
    'a checkpoint outlives its original': async t => {
        t.checkpoint('checkpoint', 14);
        t.close();
        await t.addCharacter('Aaron', 0);
        await t.deleteChat('Nira', 'main');
        await t.settle();
        await t.open('Nira', 'checkpoint');
        return { Zed: ['main', 3], Nira: ['checkpoint', 3] };
    },
};
for (const [change, run] of Object.entries(changes)) for (const late of both) {
    test(`no failing request costs a memory when ${change}${late ? ', nor a lost answer' : ''}`, async () => {
        const counted = (await twoChatsCalledMain()).t;
        counted.requests.made = 0;
        const expected = await run(counted);
        const { made } = counted.requests;
        assert.ok(made > 3);
        for (let failing = 1; failing <= made; failing++) {
            const { t } = await twoChatsCalledMain();
            Object.assign(t.requests, { made: 0, failing, late });
            await run(t);
            t.requests.failing = 0;
            await t.settle();
            for (const [name, [file, digests]] of Object.entries(expected)) {
                const world = await t.open(name, file);
                assert.deepEqual(world && t.fitting(), [digests, digests], `${name}’s “${file}” after request ${failing} failed. ${t.runtime.storageError || t.runtime.lastError}`);
                assert.equal(world.name.split(' · ')[0], name);
            }
        }
    });
}

test('only SillyTavern’s own answers count as knowledge about a chat', async () => {
    const t = createTavern();
    await t.addCharacter('Nira');
    await t.addCharacter('Zed');
    t.chats('Nira').set('Main', { messages: [{ name: 'Narrator', mes: 'Hello.' }], metadata: {} });
    const lookup = (fetchFn = t.fetchFn, context = t.getContext()) => createChatLookup(context, fetchFn);
    assert.equal(await lookup().exists('character:0:chat:Main'), true);
    assert.equal(await lookup().exists('character:0:chat:main'), true, 'Some file systems do not tell these apart.');
    assert.equal(await lookup().exists('character:0:chat:other'), false);
    assert.equal(await lookup().exists('character:5:chat:Main'), false, 'There is no such character.');
    assert.equal(await lookup().exists('character:moved:chat:Main'), false);
    assert.equal(await lookup().exists('something else'), null);
    assert.equal(await lookup(t.fetchFn, { ...t.getContext(), characters: [] }).exists('character:0:chat:Main'), null, 'The list is not loaded yet.');
    // SillyTavern answers the same when there is no folder and when reading it fails.
    assert.equal(await lookup().exists('character:1:chat:Main'), false);
    const zed = { name: 'Zed', avatar: 'Zed.png', chat_size: 100 };
    assert.equal(await lookup(t.fetchFn, { ...t.getContext(), characters: [t.characters[0], zed] }).exists('character:1:chat:Main'), null);
    zed.avatar = 'Deleted.png';
    assert.equal(await lookup(t.fetchFn, { ...t.getContext(), characters: [t.characters[0], zed] }).exists('character:1:chat:Main'), false);
    const broken = [async () => { throw new Error('offline'); }, async () => ({ ok: false, status: 500 }), async () => ({ ok: true, status: 200, json: async () => { throw new Error('no JSON'); } })];
    for (const fetchFn of broken) {
        assert.equal(await lookup(fetchFn).exists('character:0:chat:Main'), null);
        assert.equal(await lookup(fetchFn).chat('character:0:chat:Main'), null);
        assert.deepEqual(await lookup(fetchFn).named('Main'), { keys: [], complete: false });
    }
    assert.deepEqual(await lookup().named('Main'), { keys: ['character:0:chat:Main'], complete: true });
});

test('a greeting that two chats have in common does not make a memory theirs', () => {
    const memory = { id: 'memory', name: 'Nira · main', sources: { chat: { processedMessages: Array.from({ length: 4 }, (_, number) => ({ index: number, fingerprint: 'other' })) } } };
    assert.equal(claim(memory, { messages: [], memory: null, name: 'Zed' }), -1);
    assert.equal(claim(memory, { messages: [], memory: null, name: 'Nira' }), 0);
    assert.equal(claim(memory, { messages: [], memory: { id: 'memory' }, name: 'Zed' }), 0);
    assert.equal(claim({ id: 'empty', name: 'Nira · main', sources: {} }, { messages: [], memory: null, name: 'Zed' }), 0);
});
