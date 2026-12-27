import assert from 'node:assert/strict';
import test from 'node:test';
import {
    correctBinding, formerIdentifier, holdsNothingElse, isForeignCopy, leftByDeletedChat, memoryToCopy, misplacedBinding, movedMemory,
    needsCopy, presentBindings, renamedBinding, restoreBinding, usedElsewhere,
} from '../extension/chat-bindings.js';
import { conversation, decided, memoryOf, situation } from './helpers/memories.js';

const both = [true, false];
const withCopies = copies => copies ? 'with copies in chat files' : 'without copies in chat files';
const at = (place, file = 'main') => `character:${place}:chat:${file}`;
const changed = (chat, index, text = 'She smiled.') => chat.map((message, place) => place === index ? {
    ...message, mes: `${message.mes} ${text}`,
} : message);

// The memory that is bound to the open chat is its own.
async function own(world, options) {
    const run = situation(options);
    assert.equal(await decided(situation => misplacedBinding(world, situation), options, decision => decision === null), null);
    await misplacedBinding(world, run);
    return run.requests.made;
}
// It is not. Without an answer it may stay unknown whose it is, but it must not
// be used, unless there is nothing in it.
async function foreign(world, options, expected) {
    const careful = found => found
        ? [expected.bind, ''].includes(found.bind) && [expected.owner, ''].includes(found.owner)
        : !world.extractions.length;
    assert.deepEqual(await decided(situation => misplacedBinding(world, situation), options, careful), expected);
}
// The memory of a chat without a binding is found, or there is none to be taken.
async function found(options, id) {
    const world = await decided(movedMemory, options, other => !other || other.id === id);
    assert.equal(world?.id, id);
}
const undecided = options => assert.rejects(movedMemory(situation(options)), /did not say which chats/u);
const used = (world, options, expected) => decided(situation => usedElsewhere(world, situation), options, other => other || !expected)
    .then(result => assert.equal(result, expected));

// Zed’s and Nira’s chats have the same name. Since their memories were made,
// another character was added before them.
const harbour = conversation(13, 'The harbour'), mountain = conversation(17, 'The mountain');
const zed = memoryOf('zed', 'Zed · main', at(0), harbour), nira = memoryOf('nira', 'Nira · main', at(1), mountain);
const moved = {
    characters: ['Aaron', 'Zed', 'Nira'], links: { [at(0)]: 'zed', [at(1)]: 'nira' }, memories: [zed, nira],
    chats: { [at(1)]: { chat: harbour, copy: zed }, [at(2)]: { chat: mountain, copy: nira } },
};
// A story with four Digests. A branch left it after nine messages and went on in its own way.
const story = conversation(17, 'The voyage'), voyage = memoryOf('voyage', 'Nira · main', at(0), story);
const another = conversation(10, 'Another way', story.slice(0, 9)), left = memoryOf('left', 'Nira · main', at(0, 'branch'), another);
const empty = (id, name, revision = 0) => ({ ...memoryOf(id, name, '', [], 0), revision, updatedAt: '2026-07-01T00:00:00.000Z' });

for (const copies of both) test(`after a character was added, every chat gets its own memory, ${withCopies(copies)}`, async () => {
    // Zed’s chat has the place now that Nira’s had.
    await foreign(nira, { ...moved, key: at(1), copies }, { bind: 'zed', owner: at(2) });
    await found({ ...moved, key: at(2), copies }, 'nira');
    // Once that is settled, opening them again finds nothing to correct, and does not read other memories for that.
    const more = [
        memoryOf('older', 'Zed · main', at(9), harbour, 2), memoryOf('tale', 'Zed · tale', at(1, 'tale'), conversation(21, 'The tale')),
    ];
    const settled = {
        ...moved, links: { [at(0)]: 'zed', [at(1)]: 'zed', [at(2)]: 'nira', [at(9)]: 'older', [at(1, 'tale')]: 'tale' },
        memories: [zed, nira, ...more], copies,
    };
    assert.equal(await own(zed, { ...settled, key: at(1) }), copies ? 0 : 1);
    assert.equal(await own(nira, { ...settled, key: at(2) }), copies ? 0 : 1);
    assert.equal(await own(zed, { ...settled, links: { [at(0)]: 'zed', [at(1)]: 'zed' }, key: at(1) }), 0);
});

for (const copies of both) test(`a chat without a memory does not get the one of a chat with the same name, ${withCopies(copies)}`, async () => {
    const chats = { [at(1)]: { chat: conversation(1, 'Hello') }, [at(2)]: moved.chats[at(2)] };
    await foreign(nira, { ...moved, links: { [at(1)]: 'nira' }, memories: [nira], chats, key: at(1), copies }, { bind: '', owner: at(2) });
    // Nor before its messages are loaded, but then its own is not judged either.
    chats[at(1)] = { chat: [] };
    await foreign(nira, { ...moved, chats, key: at(1), copies }, { bind: '', owner: at(2) });
    await own(zed, { ...moved, chats, key: at(1), copies });
    await own({ ...nira, name: 'Former name · main' }, { ...moved, chats, key: at(1), copies });
    if (copies) await own(nira, { ...moved, chats: { ...chats, [at(1)]: { chat: [], copy: nira } }, key: at(1) });
});

test('the chat that a memory belongs to is found by its messages, its title only says where to look first', async () => {
    const options = { ...moved, characters: ['Aaron', 'Zed', 'Nira', 'Olga'], links: { [at(1)]: 'nira' }, memories: [nira], key: at(1) };
    const here = { [at(1)]: { chat: conversation(1, 'Hello') } };
    // Nira has a chat with this name, too, but the memory was made from Olga’s.
    await foreign(nira, {
        ...options, chats: { ...here, [at(2)]: { chat: conversation(9, 'The meadow') }, [at(3)]: { chat: mountain } },
    }, { bind: '', owner: at(3) });
    // A chat that has one of its own that fits as well does not need it.
    const recent = memoryOf('recent', 'Nira · main', at(2), mountain);
    await foreign(nira, {
        ...options, links: { [at(1)]: 'nira', [at(2)]: 'recent' }, memories: [nira, recent],
        chats: { ...here, [at(2)]: { chat: mountain } },
    }, { bind: '', owner: '' });
    const less = memoryOf('less', 'Nira · main', at(2), mountain, 2);
    await foreign(nira, {
        ...options, links: { [at(1)]: 'nira', [at(2)]: 'less' }, memories: [nira, less], chats: { ...here, [at(2)]: { chat: mountain } },
    }, { bind: '', owner: at(2) });
    // If both have it, it is the one that the title names.
    const shared = { ...options, chats: { ...here, [at(2)]: { chat: mountain.slice(0, 9) }, [at(3)]: { chat: mountain } } };
    assert.deepEqual(await misplacedBinding(nira, situation(shared)), { bind: '', owner: at(2) });
    // It can have been renamed since. The memory still has its former name inside.
    const first = memoryOf('nira', 'Nira · first', at(1, 'first'), mountain);
    await foreign(first, {
        ...options, memories: [first], chats: { ...here, [at(2, 'first')]: { chat: mountain } },
    }, { bind: '', owner: at(2, 'first') });
});

test('a memory that fits is the chat’s own, whatever its title says', async () => {
    for (const name of ['Zed · main', 'Former name · main']) {
        const world = { ...voyage, name };
        const options = { characters: ['Zed', 'Nira'], links: { [at(1)]: 'voyage' }, memories: [world], key: at(1) };
        await own(world, { ...options, chats: { [at(1)]: { chat: story } } });
        await own(world, { ...options, chats: { [at(1)]: { chat: changed(story, 6) } } });
        // If nothing fits any more, only the chat file can tell. An older version can have put another character’s memory there, though.
        const chats = { [at(1)]: { chat: story.slice(1), copy: world } };
        if (name.startsWith('Zed')) await foreign(world, { ...options, chats }, { bind: '', owner: '' });
        else await own(world, { ...options, chats });
        // Another one with the same name that has less does not change that, nor one that cannot be read.
        for (const unreadable of both) await own(world, {
            ...options, links: { [at(1)]: 'voyage', [at(9)]: 'left' }, memories: [world, { ...left, unreadable }],
            chats: { [at(1)]: { chat: changed(story, 6) } }, copies: false,
        });
    }
    // Nor one that has more, but is another chat's.
    const less = memoryOf('less', 'Nira · main', at(1), story, 2);
    await own(less, {
        characters: ['Zed', 'Nira'], links: { [at(0)]: 'voyage', [at(1)]: 'less' },
        memories: [less, { ...voyage, name: 'Former name · main' }], chats: { [at(0)]: { chat: story }, [at(1)]: { chat: story } },
        copies: false, key: at(1),
    });
});

test('a memory is also found if the list of the storage lacks it', async () => {
    const lost = { ...moved, key: at(1), copies: false };
    for (const unlisted of [[], ['zed'], ['nira', 'zed']]) {
        await found({ ...lost, key: at(2), links: { [at(1)]: 'nira', [at(9)]: 'nira' }, unlisted }, 'nira');
        await foreign(nira, { ...lost, unlisted }, { bind: 'zed', owner: at(2) });
    }
    // Unless there is none any more.
    await found({ ...lost, key: at(2), links: { [at(1)]: 'gone' }, memories: [] }, undefined);
});

test('the copy of a memory that this chat has nothing to do with is only in the way if all of it is stored', async () => {
    const options = { characters: ['Zed', 'Nira'], memories: [voyage], key: at(1), chats: { [at(1)]: { chat: mountain, copy: voyage } } };
    const inTheWay = async (more = {}, copy = voyage) => {
        try { return await isForeignCopy(copy, situation({ ...options, ...more })); }
        catch { return 'unknown'; }
    };
    assert.equal(await inTheWay(), true);
    // It can be the only one, or the more recent one.
    assert.equal(await inTheWay({ memories: [] }), false);
    assert.equal(await inTheWay({ memories: [memoryOf('voyage', 'Nira · main', at(0), story, 2)] }), false);
    assert.equal(await inTheWay({ memories: [{ ...voyage, unreadable: true }] }), 'unknown');
    // This can be its chat, or still be loading. An empty memory is not in the way.
    assert.equal(await inTheWay({ chats: { [at(1)]: { chat: story.slice(0, 3) } } }), false);
    assert.equal(await inTheWay({ chats: { [at(1)]: { chat: [] } } }), false);
    assert.equal(await inTheWay({ memories: [empty('voyage', 'Nira · main')] }, empty('voyage', 'Nira · main')), false);
});

test('a group has its name for itself', async () => {
    const key = 'group:7:chat:main';
    assert.equal(await own(nira, {
        ...moved, links: { ...moved.links, [key]: 'nira' }, chats: { ...moved.chats, [key]: { chat: story } }, key,
    }), 0);
    // But once it is restored, its file can name the memory that was set aside when it could not be loaded.
    const before = memoryOf('before', 'Nira · main', key, story), fresh = empty('fresh', 'Nira · main');
    const restored = {
        characters: ['Nira'], links: { [key]: 'fresh', 'character:moved:chat:main': 'before' }, memories: [before, fresh],
        chats: { [key]: { chat: story, copy: before } }, key,
    };
    await foreign(fresh, restored, { bind: 'before', owner: '' });
    // Not if the present one has something, the file names nothing that fits, or another chat uses that.
    await own(memoryOf('fresh', 'Nira · main', key, story, 1), restored);
    await own(fresh, { ...restored, chats: { [key]: { chat: mountain, copy: before } } });
    await own(fresh, { ...restored, memories: [fresh] });
    await own(fresh, {
        ...restored, links: { [key]: 'fresh', 'group:7:chat:parent': 'before' },
        chats: { ...restored.chats, 'group:7:chat:parent': { chat: story } },
    });
});

test('of two chats with the same beginning, each keeps its own memory', async () => {
    // Nira’s place leads to the memory of Zed’s chat. Her own lacks a message that was edited since.
    const [zeds, niras] = [
        voyage, { ...left, updatedAt: '2026-05-01T00:00:00.000Z' },
    ].map(world => ({ ...world, name: 'Former name · main' }));
    const chat = changed(another, 12);
    const options = {
        characters: ['Aaron', 'Zed', 'Nira'], links: { [at(2)]: 'voyage', [at(3)]: 'left' }, memories: [zeds, niras],
        chats: { [at(1)]: { chat: story }, [at(2)]: { chat } }, copies: false, key: at(2),
    };
    await foreign(zeds, options, { bind: 'left', owner: at(1) });
    // If no chat claims the one that is bound, or not more of it, one that does not fit completely is no reason to give it up.
    await own(zeds, { ...options, chats: { [at(2)]: { chat } } });
    for (const [his, hers] of [[story.slice(0, 5), changed(story, 14)], [story.slice(0, 9), another]]) {
        await own({ ...voyage, name: 'Zed · main' }, {
            ...options, links: { [at(2)]: 'voyage' }, chats: { [at(1)]: { chat: his }, [at(2)]: { chat: hers } },
        });
    }
    // She may have none, for example because her chat was only copied from his. Repairing his for it would drop what it does not have.
    for (const name of ['Zed · main', 'Former name · main']) for (const its of [{}, { [at(1)]: 'less' }, { [at(1)]: 'voyage' }]) {
        const world = { ...voyage, name }, less = memoryOf('less', 'Zed · main', at(1), story, 1);
        await foreign(world, { ...options, links: { [at(2)]: 'voyage', ...its }, memories: [world, less] }, { bind: '', owner: at(1) });
    }
    // Hers can be the new version of a character that had her name before. Only while that is not known, the name is enough.
    const world = { ...voyage, name: 'Nira · main' }, named = { ...options, links: { [at(2)]: 'voyage' }, memories: [world] };
    assert.deepEqual(await misplacedBinding(world, situation(named)), { bind: '', owner: at(1) });
    assert.equal(await misplacedBinding(world, situation({ ...named, chats: { ...named.chats, [at(1)]: null } })), null);
});

test('an edited chat gets its own memory back, even if no chat claims the one it is bound to', async () => {
    const options = { characters: ['Aaron', 'Zed'], copies: false, key: at(1) };
    // That was a deleted character's. The edited message is the last one, so nothing after it shows that memory and chat belong together.
    await foreign(nira, {
        ...options, links: { [at(1)]: 'nira', [at(0)]: 'zed' }, memories: [nira, zed], chats: { [at(1)]: { chat: changed(harbour, 11) } },
    }, { bind: 'zed', owner: '' });
    // It can also be the chat's own from before all of it was replaced.
    const former = memoryOf('former', 'Zed · main', at(1), mountain);
    await foreign(former, {
        ...options, links: { [at(1)]: 'former', [at(0)]: 'zed' }, memories: [former, zed],
        chats: { [at(1)]: { chat: changed(harbour, 11) } },
    }, { bind: 'zed', owner: '' });
    // While that one cannot be read, nothing is decided. A damaged one does not become readable again, so it does not count.
    const other = more => ({
        ...options, links: { [at(1)]: 'nira', [at(0)]: 'zed' }, memories: [nira, { ...zed, ...more }],
        chats: { [at(1)]: { chat: harbour } },
    });
    await assert.rejects(misplacedBinding(nira, situation(other({ unreadable: true }))), /Not available/u);
    await foreign(nira, other({ corrupt: true }), { bind: '', owner: '' });
});

test('an empty memory is not filled from a chat of another character', async () => {
    const world = empty('empty', 'Nira · main'), options = { ...moved, memories: [world] };
    for (const copies of both) await foreign(world, {
        ...options, links: { [at(1)]: 'empty' }, key: at(1), copies,
    }, { bind: '', owner: '' });
    // In its own chat it is only given up if the chat file has a copy of one that was made from this chat.
    assert.equal(await own(world, { ...options, links: { [at(2)]: 'empty' }, key: at(2), copies: false }), 0);
    await foreign(world, { ...options, links: { [at(2)]: 'empty' }, key: at(2) }, { bind: '', owner: '' });
    await own(world, { ...options, links: { [at(2)]: 'empty' }, chats: { [at(2)]: { chat: mountain, copy: zed } }, key: at(2) });
});

for (const revision of [0, 3]) test(`an empty memory that a deleted character left behind does not hide a chat’s own, ${revision ? 'erased' : 'never filled'}`, async () => {
    const world = empty('empty', 'Olga · main', revision), links = { [at(1)]: 'empty', [at(0)]: 'zed' };
    await foreign(world, { ...moved, links, memories: [world, zed], key: at(1), copies: false }, { bind: 'zed', owner: '' });
});

test('an erased memory stays erased, even if an older copy of it was left behind', async () => {
    const options = { ...moved, links: { [at(1)]: 'erased', [at(9)]: 'older' }, key: at(1), copies: false };
    for (const name of ['Zed · main', 'Former name · main']) {
        const world = empty('erased', name, 1), older = { ...zed, id: 'older', name };
        await own(world, { ...options, memories: [world, older] });
        // One that was saved later is no older copy, and one that was never saved was not erased.
        for (const memories of [[world, { ...older, updatedAt: '2026-08-01T00:00:00.000Z' }], [empty('erased', name), older]]) {
            await foreign(memories[0], { ...options, memories }, { bind: 'older', owner: '' });
        }
        // If the chat file names the older one, that is the right one.
        await foreign(world, {
            ...options, memories: [world, older], chats: { [at(1)]: { chat: harbour, copy: older } }, copies: true,
        }, { bind: 'older', owner: '' });
    }
    // The older one can still have the character's former name.
    const world = empty('erased', 'Zed · main', 1);
    await own(world, { ...options, memories: [world, { ...zed, id: 'older', name: 'Former name · main' }] });
    // Its copy in the chat file does not bring it back either.
    await own({ ...world, id: 'zed' }, {
        ...options, links: { [at(1)]: 'zed' }, memories: [{ ...world, id: 'zed' }], chats: { [at(1)]: { chat: harbour, copy: zed } },
        copies: true,
    });
});

for (const copies of both) for (const [change, chat] of Object.entries({
    continued: conversation(20, 'Later', mountain),
    edited: conversation(20, 'Later', changed(mountain, 6)),
    shortened: conversation(20, 'Later', mountain.slice(0, 6)),
})) test(`an older copy at a former place does not replace the memory of a chat that was ${change} since, ${withCopies(copies)}`, async () => {
    // The titles do not tell which chat they belong to: its character was renamed.
    const older = { ...nira, id: 'older', name: 'Former name · main' }, recent = memoryOf('recent', 'Former name · main', at(2), chat);
    const options = {
        characters: ['Zed', 'Nira'], links: { [at(1)]: 'older', [at(2)]: 'recent' }, memories: [older, recent],
        chats: { [at(1)]: { chat, copy: recent } }, copies,
    };
    if (copies) await foreign(older, { ...options, key: at(1) }, { bind: 'recent', owner: '' });
    // If no file names the recent one and it cannot be read now, the older one has to do until the chat is opened again.
    else assert.deepEqual(await misplacedBinding(older, situation({ ...options, key: at(1) })), { bind: 'recent', owner: '' });
    // Bound again, it stays, also if a message is edited that it was made from. A damaged one is not looked at.
    const settled = { ...options, links: { [at(1)]: 'recent', [at(9)]: 'older' }, key: at(1) };
    await own(recent, settled);
    await own(recent, { ...settled, chats: { [at(1)]: { chat: changed(chat, 22), copy: recent } } });
    await own(older, {
        ...options, links: { [at(1)]: 'older', [at(2)]: 'recent' }, memories: [older, { ...recent, corrupt: true }],
        chats: { [at(1)]: { chat: mountain } }, key: at(1),
    });
});

test('the memory that a chat file names is the right one, even if another has more', async () => {
    const recent = memoryOf('recent', 'Nira · main', at(1), mountain, 2);
    await foreign(nira, {
        characters: ['Zed', 'Nira'], links: { [at(1)]: 'nira', [at(2)]: 'recent' }, memories: [nira, recent],
        chats: { [at(1)]: { chat: mountain, copy: recent } }, key: at(1),
    }, { bind: 'recent', owner: '' });
});

test('a copy in the chat file that cannot be attached only counts if it has more', async () => {
    const options = { characters: ['Nira'], links: { [at(0)]: 'nira' }, memories: [nira], key: at(0) };
    const present = memoryOf('nira', 'Nira · main', at(0), mountain, 2);
    // It is not stored here.
    for (const digests of [1, 2, 3]) {
        const chats = { [at(0)]: { chat: mountain, copy: memoryOf('copy', 'Nira · main', at(0), mountain, digests) } };
        if (digests > 2) await foreign(present, { ...options, chats }, { bind: '', owner: '' });
        else await own(present, { ...options, chats });
        // Nor does it count at all once the user has deleted that memory.
        await own(present, { ...options, chats, deleted: ['copy'] });
    }
    // It is stored, but the memory of the chat that this one was copied from. Of a branch's parent it does not count either way.
    for (const digests of [1, 3]) for (const parent of [undefined, 'main']) {
        const original = memoryOf('original', 'Nira · main', at(0), mountain, digests);
        const copied = memoryOf('nira', 'Nira · copy', at(0, 'copy'), mountain, 2);
        const decision = await misplacedBinding(copied, situation({
            ...options, links: { [at(0)]: 'original', [at(0, 'copy')]: 'nira' }, memories: [original, copied], key: at(0, 'copy'),
            chats: { [at(0)]: { chat: mountain, copy: original }, [at(0, 'copy')]: { chat: mountain, copy: original, parent } },
        }));
        assert.deepEqual(decision, digests > 2 && !parent ? { bind: '', owner: '' } : null);
    }
    // If a branch's parent has lost its memory, the copy is all there is of it.
    await foreign({ ...present, name: 'Nira · branch' }, {
        ...options, links: { [at(0, 'branch')]: 'nira' }, key: at(0, 'branch'),
        chats: { [at(0, 'branch')]: { chat: mountain, copy: memoryOf('copy', 'Nira · main', at(0), mountain, 3), parent: 'main' } },
    }, { bind: '', owner: '' });
});

for (const copies of both) test(`a new branch does not get what another chat with its name left behind, ${withCopies(copies)}`, async () => {
    const options = {
        characters: ['Nira'], links: { [at(0)]: 'voyage', [at(0, 'branch')]: 'left' }, memories: [voyage, left], copies,
        chats: { [at(0)]: { chat: story, copy: voyage }, [at(0, 'branch')]: { chat: story, copy: voyage, parent: 'main' } },
    };
    await foreign(left, { ...options, key: at(0, 'branch') }, { bind: '', owner: '' });
    // At another place it is not taken for the branch's own either.
    const chats = { [at(1)]: options.chats[at(0)], [at(1, 'branch')]: options.chats[at(0, 'branch')] };
    await found({ ...options, characters: ['Aaron', 'Nira'], chats, key: at(1, 'branch') }, undefined);
    // The chat that had the name can have been renamed. Then it finds it.
    chats[at(1, 'tale')] = { chat: another, copy: left, parent: 'main' };
    await found({
        ...options, characters: ['Aaron', 'Nira'], links: { ...options.links, [at(1, 'branch')]: 'voyage' }, chats, key: at(1, 'tale'),
    }, 'left');
});

test('a new branch does not get a former branch’s memory either if all of it fits, but the parent has more', async () => {
    const former = memoryOf('former', 'Nira · main', at(0, 'branch'), story, 2);
    const options = {
        characters: ['Nira'], links: { [at(0)]: 'voyage', [at(0, 'branch')]: 'former' }, memories: [voyage, former], key: at(0, 'branch'),
    };
    const chats = { [at(0)]: { chat: story, copy: voyage }, [at(0, 'branch')]: { chat: story, copy: voyage, parent: 'main' } };
    await foreign(former, { ...options, chats }, { bind: '', owner: '' });
    await found({
        ...options, characters: ['Aaron', 'Nira'], chats: { [at(1)]: chats[at(0)], [at(1, 'branch')]: chats[at(0, 'branch')] },
        key: at(1, 'branch'),
    }, undefined);
    // Its own only lacks the last Digest of its parent.
    const branch = memoryOf('branch', 'Nira · main', at(0, 'branch'), story, 3);
    await own(branch, { ...options, links: { [at(0)]: 'voyage', [at(0, 'branch')]: 'branch' }, memories: [voyage, branch], chats });
});

test('a new branch does not get what another chat left behind, even if its parent’s memory is still empty', async () => {
    const options = { characters: ['Nira'], links: { [at(0, 'branch')]: 'left' }, memories: [left], key: at(0, 'branch') };
    await foreign(left, {
        ...options, chats: { [at(0, 'branch')]: { chat: story, copy: empty('new', 'Nira · main'), parent: 'main' } },
    }, { bind: '', owner: '' });
});

for (const edited of both) test(`a branch keeps its memory${edited ? ' when an early message is edited' : ''}`, async () => {
    const beginning = story.slice(0, 14);
    const chat = edited ? changed(beginning, 2) : beginning;
    const branch = memoryOf('branch', 'Nira · main', at(0, 'branch'), beginning);
    const options = {
        characters: ['Aaron', 'Nira'], memories: [voyage, branch], key: at(1, 'branch'),
        chats: { [at(1)]: { chat: story }, [at(1, 'branch')]: { chat, parent: 'main' } },
    };
    await own(branch, { ...options, links: { [at(0)]: 'voyage', [at(1, 'branch')]: 'branch' }, copies: false });
    await found({ ...options, links: { [at(0)]: 'voyage', [at(0, 'branch')]: 'branch' }, copies: false }, 'branch');
    // Its file can still have the copy that it got from its parent, or one that an older version put there.
    for (const copy of [voyage, zed]) {
        await own(branch, {
            ...options, links: { [at(1)]: 'voyage', [at(1, 'branch')]: 'branch' },
            chats: { [at(1)]: { chat: story, copy: voyage }, [at(1, 'branch')]: { chat, copy, parent: 'main' } },
        });
    }
    // At another place it is found as well, even if it lacks the last Digest of what the parent's copy has.
    const part = memoryOf('part', 'Nira · main', at(0, 'branch'), beginning, 2);
    if (!edited) await found({
        ...options, memories: [voyage, part], links: { [at(0)]: 'voyage', [at(0, 'branch')]: 'part' },
        chats: { [at(1)]: { chat: story, copy: voyage }, [at(1, 'branch')]: { chat, copy: voyage, parent: 'main' } },
    }, 'part');
    // Unless the parent's is not stored any more. Then the copy is all there is of it.
    if (!edited) await found({
        ...options, memories: [part], links: { [at(0, 'branch')]: 'part' },
        chats: { [at(1, 'branch')]: { chat, copy: voyage, parent: 'main' } },
    }, undefined);
});

test('a branch keeps its memory when a late message is edited, or one that its parent’s copy does not fit either', async () => {
    const beginning = story.slice(0, 14), branch = digests => memoryOf('branch', 'Nira · main', at(0, 'branch'), beginning, digests);
    const options = { characters: ['Nira'], links: { [at(0)]: 'voyage', [at(0, 'branch')]: 'branch' }, key: at(0, 'branch') };
    const chats = (chat, copy) => ({ [at(0)]: { chat: story, copy: voyage }, [at(0, 'branch')]: { chat, copy, parent: 'main' } });
    await own(branch(3), { ...options, memories: [voyage, branch(3)], chats: chats(changed(beginning, 11), zed) });
    await own(branch(1), { ...options, memories: [voyage, branch(1)], chats: chats(changed(beginning, 6), voyage) });
});

test('answers that two chats have in common by chance do not make a branch’s memory its own', async () => {
    // The user always writes the same.
    const terse = chat => chat.map(message => message.is_user ? { ...message, mes: 'Go on.' } : message);
    const [main, former] = [terse(story), terse(another)];
    const memories = [memoryOf('voyage', 'Nira · main', at(0), main), memoryOf('left', 'Nira · main', at(0, 'branch'), former)];
    for (const copies of both) await foreign(memories[1], {
        characters: ['Nira'], links: { [at(0)]: 'voyage', [at(0, 'branch')]: 'left' }, memories, copies, key: at(0, 'branch'),
        chats: { [at(0)]: { chat: main, copy: memories[0] }, [at(0, 'branch')]: { chat: main, copy: memories[0], parent: 'main' } },
    }, { bind: '', owner: '' });
});

test('without a copy in its file, a branch does not take a memory over that lacks its last messages', async () => {
    const options = {
        characters: ['Aaron', 'Nira'], links: { [at(0)]: 'voyage', [at(0, 'branch')]: 'left' }, memories: [voyage, left],
        chats: { [at(1)]: { chat: story }, [at(1, 'branch')]: { chat: another.slice(0, 15), parent: 'main' } },
        copies: false, key: at(1, 'branch'),
    };
    await found(options, undefined);
    // It starts from a copy of what fits.
    assert.equal((await memoryToCopy(at(1), situation(options))).id, 'left');
});

test('an empty memory of a branch is not exchanged for one that another chat with its name left behind', async () => {
    const world = empty('empty', 'Nira · main');
    await own(world, {
        characters: ['Aaron', 'Nira'], memories: [voyage, left, world],
        links: { [at(0)]: 'voyage', [at(0, 'branch')]: 'left', [at(1, 'branch')]: 'empty' },
        chats: { [at(1)]: { chat: story }, [at(1, 'branch')]: { chat: story, parent: 'main' } }, copies: false, key: at(1, 'branch'),
    });
});

for (const copies of both) test(`the chats of a renamed character keep their memories, ${withCopies(copies)}`, async () => {
    // SillyTavern can rename it in its chats as well, and the user can have another name now, too.
    const renamed = chat => chat.map(message => ({ ...message, name: message.is_user ? 'Me' : 'Aya' }));
    const other = memoryOf('zed', 'Zed · main', at(2), harbour);
    const options = {
        characters: ['Aya', 'Mara', 'Zed'], memories: [voyage, left, other], copies,
        links: { [at(1)]: 'voyage', [at(1, 'branch')]: 'left', [at(2)]: 'zed' },
        chats: {
            [at(0)]: { chat: renamed(story), copy: voyage }, [at(0, 'branch')]: { chat: renamed(another), copy: left, parent: 'main' },
            [at(2)]: { chat: harbour, copy: other },
        },
    };
    await found({ ...options, key: at(0) }, 'voyage');
    await found({ ...options, key: at(0, 'branch') }, 'left');
    await own(voyage, { ...options, links: { ...options.links, [at(0)]: 'voyage' }, key: at(0) });
    await own(left, { ...options, links: { ...options.links, [at(0, 'branch')]: 'left' }, key: at(0, 'branch') });
    // Another character can still have the former name.
    await found({ ...options, characters: ['Aya', 'Nira', 'Zed'], key: at(0) }, 'voyage');
});

test('without its first message a chat does not match its memory any more, but its file still names it', async () => {
    const options = { characters: ['Nira'], links: { [at(0)]: 'voyage' }, memories: [voyage], key: at(0) };
    await own(voyage, { ...options, chats: { [at(0)]: { chat: story.slice(1), copy: voyage } } });
    // A new chat can have the name that this one had before.
    await foreign(voyage, { ...options, chats: { [at(0)]: { chat: conversation(1, 'Hello') } } }, { bind: '', owner: '' });
    // At another place its title has to name the character as well.
    const later = { ...options, characters: ['Aaron', 'Nira'], chats: { [at(1)]: { chat: story.slice(1), copy: voyage } }, key: at(1) };
    await found(later, 'voyage');
    const other = { ...voyage, name: 'Aaron · main' };
    await found({ ...later, memories: [other], chats: { [at(1)]: { chat: story.slice(1), copy: other } } }, undefined);
    // Its identifier is replaced then, too.
    assert.equal(await formerIdentifier(voyage, situation({ ...later, links: { [at(1)]: 'voyage' } })), at(0));
    // Under another name nothing shows any more that it is this chat's.
    await found({ ...options, chats: { [at(0, 'tale')]: { chat: story.slice(1), copy: voyage } }, key: at(0, 'tale') }, undefined);
});

test('a memory that was attached on purpose stays attached', async () => {
    const metadata = { continuityAttachmentHistory: {
        version: 1, chatId: 'main', ownerKind: 'character', activeId: 'zed', previous: { id: 'nira', name: 'Nira · main', revision: 1 },
    } };
    assert.equal(await own(zed, {
        ...moved, links: { [at(2)]: 'zed' }, chats: { ...moved.chats, [at(2)]: { chat: mountain, metadata } }, key: at(2),
    }), 0);
});

test('the copy in a chat file is used if the memory it names is not stored, rather than an older one', async () => {
    const older = memoryOf('older', 'Nira · main', at(0), story, 2);
    const options = {
        characters: ['Nira'], links: { [at(0)]: 'older', [at(1)]: 'voyage' }, memories: [older],
        chats: { [at(0)]: { chat: story, copy: voyage } }, key: at(0),
    };
    await foreign(older, options, { bind: '', owner: '' });
    await found({ ...options, links: { [at(1)]: 'older', [at(2)]: 'voyage' } }, undefined);
});

for (const copies of both) test(`a new branch or a copied chat does not take the memory of its original, ${withCopies(copies)}`, async () => {
    const options = { characters: ['Nira'], links: { [at(0)]: 'voyage' }, memories: [voyage], copies };
    for (const parent of ['main', undefined]) {
        const chats = { [at(0)]: { chat: story, copy: voyage }, [at(0, 'other')]: { chat: story, copy: voyage, parent } };
        await found({ ...options, chats, key: at(0, 'other') }, undefined);
        // Not even if only the memory itself names the original, or if it is not known whether that still exists.
        await found({ ...options, links: {}, chats, key: at(0, 'other') }, undefined);
        await undecided({ ...options, chats: { ...chats, [at(0)]: null }, key: at(0, 'other') });
    }
});

test('a chat that was copied to a new version of its character gets a copy, wherever the original is now', async () => {
    const copied = {
        characters: ['Zed', 'Nira', 'Nira'], links: { [at(0)]: 'voyage' }, memories: [voyage],
        chats: { [at(1)]: { chat: story }, [at(2)]: { chat: story } }, copies: false, key: at(1),
    };
    // The original was not opened since its character moved. Its title still leads to it.
    await found(copied, undefined);
    assert.equal((await memoryToCopy('', situation(copied))).id, 'voyage');
    await found({ ...copied, chats: { [at(1)]: { chat: story } } }, 'voyage');
    await found({ ...copied, chats: { ...copied.chats, [at(0)]: { chat: harbour } } }, undefined);
    // The new version can have a name of its own.
    const other = { ...copied, characters: ['Zed', 'Nira the Second', 'Nira'] };
    await found(other, undefined);
    assert.equal((await memoryToCopy('', situation(other))).id, 'voyage');
    // The original can also still be where its binding says, whatever the title says.
    const former = { ...voyage, name: 'Former name · main' };
    await found({
        ...copied, characters: ['Zed', 'Nira'], memories: [former], chats: { [at(0)]: { chat: story }, [at(1)]: { chat: story } },
    }, undefined);
});

test('a chat keeps the copy in its file if another chat went on with the memory that this names', async () => {
    // The original, or a copy of it, was shortened.
    const shortened = { ...memoryOf('voyage', 'Nira · main', at(0), story, 2), revision: voyage.revision + 2 };
    const leftover = memoryOf('leftover', 'Nira · main', at(5), story, 3);
    const options = {
        characters: ['Aaron', 'Nira'], links: { [at(0)]: 'voyage' }, memories: [shortened],
        chats: { [at(1)]: { chat: story, copy: voyage } }, key: at(1),
    };
    await found(options, undefined);
    // Neither does one that another chat left under its name replace it, unless that has as much.
    await found({ ...options, links: { [at(0)]: 'voyage', [at(5)]: 'leftover' }, memories: [shortened, leftover] }, undefined);
    await found({
        ...options, links: { [at(0)]: 'voyage', [at(5)]: 'leftover' }, memories: [shortened, { ...voyage, id: 'leftover' }],
    }, 'leftover');
    const copy = (stored, more) => decided(situation => needsCopy(stored, situation), {
        ...options, memories: [stored], ...more,
    }, other => other);
    assert.equal(await copy(shortened), true);
    // What is stored can also be behind, while its files are still syncing. Then the copy is not all there is.
    assert.equal(await needsCopy({ ...shortened, revision: 1 }, situation(options)), false);
    assert.equal(await needsCopy(voyage, situation({ ...options, memories: [voyage] })), false);
    assert.equal(await copy(voyage, { chats: { ...options.chats, [at(0)]: { chat: story } } }), true);
});

test('a copy that an older version put into the wrong chat file does not keep a chat from its own memory', async () => {
    await found({ ...moved, chats: { [at(2)]: { chat: mountain, copy: zed } }, key: at(2) }, 'nira');
});

test('a chat that was renamed before its character moved finds its memory if all of it fits', async () => {
    // It still has its former name inside.
    const world = { ...voyage, name: 'Nira · first', sources: { [at(0, 'first')]: voyage.sources[at(0)] } };
    const options = { characters: ['Aaron', 'Nira'], links: { [at(0)]: 'voyage' }, memories: [world], copies: false, key: at(1) };
    await found({ ...options, chats: { [at(1)]: { chat: story } } }, 'voyage');
    await found({ ...options, chats: { [at(1)]: { chat: changed(story, 6) } } }, undefined);
});

test('a chat without messages, or with a memory of two chats, is left as it is', async () => {
    const options = { characters: ['Aaron', 'Nira'], links: { [at(0)]: 'voyage' }, key: at(1) };
    const shared = { ...voyage, sources: { ...voyage.sources, [at(0, 'other')]: voyage.sources[at(0)] } };
    await found({ ...options, memories: [voyage], chats: { [at(1)]: { chat: [], copy: voyage } } }, undefined);
    for (const copies of both) await found({
        ...options, memories: [shared], chats: { [at(1)]: { chat: story, copy: shared } }, copies,
    }, undefined);
});

test('of several memories under former places, the one with most of the chat is used, and of equal ones the most recent', async () => {
    const chat = changed(story, 9);
    const less = memoryOf('less', 'Nira · main', at(0), story, 2);
    const older = { ...voyage, id: 'older', updatedAt: '2026-05-01T00:00:00.000Z' };
    const options = {
        characters: ['Aaron', 'Nira'], links: { [at(0)]: 'less', [at(2)]: 'older', [at(3)]: 'voyage' }, memories: [less, older, voyage],
        copies: false, key: at(1),
    };
    await found({ ...options, memories: [less, older], chats: { [at(1)]: { chat } } }, 'older');
    assert.equal((await movedMemory(situation({ ...options, chats: { [at(1)]: { chat } } }))).id, 'voyage');
});

test('a checkpoint only takes the memory of a chat that is gone if all of it fits', async () => {
    const options = { characters: ['Nira'], links: { [at(0)]: 'voyage' }, memories: [voyage], key: at(0, 'checkpoint') };
    await found({ ...options, chats: { [at(0, 'checkpoint')]: { chat: story, copy: voyage, parent: 'main' } } }, 'voyage');
    await found({ ...options, chats: { [at(0, 'checkpoint')]: { chat: story.slice(0, 14), copy: voyage, parent: 'main' } } }, undefined);
    // Under the name of its original it is not taken for that either.
    await found({
        ...options, characters: ['Aaron', 'Nira'], chats: { [at(1)]: { chat: story.slice(0, 14), copy: voyage, parent: 'main' } },
        key: at(1),
    }, undefined);
});

for (const copies of both) for (const reused of both) {
    test(`a chat that was renamed unnoticed finds its memory again${reused ? ', even if another one has its former name now' : ''}, ${withCopies(copies)}`, async () => {
        const other = memoryOf('other', 'Nira · main', at(1), mountain);
        const options = {
            characters: ['Aaron', 'Nira'], links: { [at(0)]: 'voyage', ...reused && { [at(1)]: 'other' } }, key: at(1, 'tale'),
            chats: { [at(1, 'tale')]: { chat: story, copy: voyage }, ...reused && { [at(1)]: { chat: mountain, copy: other } } },
        };
        await found({ ...options, memories: [voyage, other], copies }, 'voyage');
        // Without an answer it does not get an older copy that was left under its present name either.
        const older = memoryOf('older', 'Nira · main', at(0, 'tale'), story, 2);
        await found({ ...options, links: { ...options.links, [at(0, 'tale')]: 'older' }, memories: [voyage, other, older] }, 'voyage');
    });
}

// Without a copy in its file, nothing leads to the memory of a chat that was renamed unnoticed. It has to be recognised.
const tale = at(0, 'tale');
const unnamed = {
    characters: ['Nira'], links: { [at(0)]: 'voyage' }, memories: [voyage], copies: false, chats: { [tale]: { chat: story } }, key: tale,
};
const part = memoryOf('part', 'Nira · main', at(0, 'gone'), story, 2);

test('without a copy in its file, the memory of a chat that was renamed unnoticed has to fit completely', async () => {
    await found(unnamed, 'voyage');
    await found({ ...unnamed, chats: { [tale]: { chat: story.slice(0, 7) } } }, undefined);
    await found({ ...unnamed, chats: { [tale]: { chat: changed(story, 13) } } }, undefined);
    // Of several it is the one with most of the chat.
    const links = { [at(0)]: 'voyage', [at(0, 'gone')]: 'part' };
    for (const memories of [[voyage, part], [part, voyage]]) assert.equal(
        (await movedMemory(situation({ ...unnamed, links, memories }))).id, 'voyage'
    );
    // With copies in chat files it would have one. Then nothing has to be searched, unless its file names it.
    const never = situation({ ...unnamed, copies: true });
    assert.equal(await movedMemory(never), null);
    assert.equal(never.requests.made, 0);
    await found({ ...unnamed, copies: true, chats: { [tale]: { chat: changed(story, 13), copy: voyage } } }, 'voyage');
});

test('a memory that is recognised that way may not be another chat’s, nor one that no chat was bound to', async () => {
    const existing = { [tale]: { chat: story }, [at(0)]: { chat: mountain } };
    await found({ ...unnamed, chats: existing }, undefined);
    // The other chat can also be one that only the memory itself names.
    await found({
        ...unnamed, links: { [at(0, 'gone')]: 'voyage' }, chats: { [tale]: { chat: story }, [at(0)]: { chat: story } },
    }, undefined);
    await found({
        ...unnamed, memories: [{ ...voyage, sources: { ...voyage.sources, [at(0, 'other')]: voyage.sources[at(0)] } }],
    }, undefined);
    for (const other of [
        { links: {} }, { memories: [{ ...voyage, name: 'Zed · main' }] }, { memories: [{ ...voyage, corrupt: true }] },
    ]) await found({ ...unnamed, ...other }, undefined);
    // A character can have many chats. The memories of those that exist are not read.
    const run = situation({ ...unnamed, chats: existing });
    await movedMemory(run);
    assert.equal(run.requests.made, 2);
});

test('a new branch rather starts from its parent’s memory than from one that has less and that no chat uses', async () => {
    const chats = { [at(0)]: { chat: story }, [tale]: { chat: story, parent: 'main' } };
    await found({ ...unnamed, links: { [at(0)]: 'voyage', [at(0, 'gone')]: 'part' }, memories: [voyage, part], chats }, undefined);
    await found({ ...unnamed, links: { [at(0, 'gone')]: 'part' }, memories: [part], chats }, 'part');
});

test('a copy that is ahead of the stored memory is used instead, unless the memory was only imported from it', async () => {
    const options = { characters: ['Aaron', 'Nira'], links: { [at(0)]: 'voyage' }, key: at(1) }, revision = voyage.revision + 40;
    const chats = updatedAt => ({ [at(1)]: { chat: story, copy: { ...voyage, revision, updatedAt } } });
    assert.equal(await movedMemory(situation({ ...options, memories: [voyage], chats: chats('2026-06-02T00:00:00.000Z') })), null);
    await found({ ...options, memories: [voyage], chats: chats('2026-05-01T00:00:00.000Z') }, 'voyage');
});

test('a deleted memory does not come back, unless the chat was bound to it again', async () => {
    const options = {
        characters: ['Aaron', 'Nira'], memories: [voyage], chats: { [at(1)]: { chat: story, copy: voyage } }, deleted: ['voyage'],
        key: at(1),
    };
    await found(options, undefined);
    await found({ ...options, links: { [at(0)]: 'voyage' } }, 'voyage');
    const renamed = {
        ...options, memories: [{ ...voyage, name: 'Former name · main' }], links: { [at(1, 'former')]: 'voyage' },
        chats: { [at(1)]: { chat: story, copy: { ...voyage, name: 'Former name · main' } } },
    };
    await found(renamed, 'voyage');
    // Nor is one from before it looked for instead.
    await found({
        ...options, links: { [at(0, 'gone')]: 'part' }, memories: [part], copies: false,
        chats: { [at(1)]: { chat: story, metadata: { continuityMemory: { world: voyage } } } },
    }, undefined);
    // Nor does its copy in the chat file count against a new one.
    const fresh = memoryOf('fresh', 'Nira · main', at(1), story, 2);
    await own(fresh, { ...options, links: { [at(1)]: 'fresh' }, memories: [fresh] });
    await found({ ...options, links: { [at(0)]: 'fresh' }, memories: [fresh] }, 'fresh');
});

for (const copies of both) test(`a branch starts from its parent’s memory, wherever that is bound, ${withCopies(copies)}`, async () => {
    const options = {
        characters: ['Aaron', 'Nira'], memories: [zed, voyage], copies, key: at(1, 'branch'),
        chats: { [at(1)]: { chat: story, copy: voyage }, [at(1, 'branch')]: { chat: story.slice(0, 14), parent: 'main' } },
    };
    const source = links => decided(situation => memoryToCopy(at(1), situation), { ...options, links }, () => true);
    assert.equal((await source({ [at(1)]: 'voyage' })).id, 'voyage');
    // The place that its parent has now still leads to another character's memory.
    assert.equal((await source({ [at(0)]: 'voyage', [at(1)]: 'zed' })).id, 'voyage');
    assert.equal(await source({ [at(1)]: 'zed' }), null);
    // One that another chat left under the branch's own name only counts if it has more, and more than a greeting.
    const less = memoryOf('less', 'Nira · main', at(0, 'branch'), story, 1);
    const greeting = memoryOf('greeting', 'Nira · main', at(0, 'branch'), conversation(6, 'Elsewhere', story.slice(0, 2)));
    for (const [world, links, expected] of [[less, { [at(1)]: 'voyage' }, 'voyage'], [less, {}, 'less'], [greeting, {}, undefined]]) {
        assert.equal((await memoryToCopy(at(1), situation({
            ...options, memories: [voyage, world], links: { ...links, [at(0, 'branch')]: world.id },
        })))?.id, expected);
    }
});

// The memory is bound to Nira’s chat. Another chat has the same messages.
const here = { [at(0, 'other')]: { chat: story } };
const sharing = { characters: ['Nira'], links: { [at(0)]: 'voyage' }, memories: [voyage], key: at(0, 'other') };

test('a memory counts as used while another chat can claim it, and while that is not known', async () => {
    await used(voyage, { ...sharing, chats: { ...here, [at(0)]: { chat: story } } }, true);
    await used(voyage, { ...sharing, chats: { ...here, [at(0)]: null } }, true);
    await used(voyage, { ...sharing, chats: here }, false);
    // Without any binding, the identifier inside names the other chat. It counts if the memory fits that at least as well.
    await used(voyage, { ...sharing, links: {}, chats: { ...here, [at(0)]: { chat: story } } }, true);
    await used(voyage, { ...sharing, links: {}, chats: { ...here, [at(0)]: { chat: story.slice(0, 7) } } }, false);
});

test('after its character moved, the other chat is looked for by its name', async () => {
    const present = { ...sharing, characters: ['Aaron', 'Nira'], key: at(1, 'other') };
    const chats = { [at(1, 'other')]: { chat: story }, [at(1)]: { chat: story } };
    await used(voyage, { ...present, chats }, true);
    // It is still its memory if it was edited since.
    await used(voyage, { ...present, chats: { ...chats, [at(1)]: { chat: changed(story, 6) } } }, true);
    // The title does not have to name its character, nor does that have to be the one of this chat.
    const former = { ...voyage, name: 'Former name · main' };
    await used(former, { ...present, memories: [former], chats }, true);
    await used(former, {
        ...present, characters: ['Olga', 'Nira'], memories: [former],
        chats: { [at(1, 'other')]: { chat: story }, [at(0)]: { chat: story } },
    }, true);
    await used(voyage, {
        ...sharing, characters: ['Zed', 'Nira'], links: { [at(5)]: 'voyage' }, chats: { ...here, [at(1)]: { chat: story } },
    }, true);
});

test('a chat that has a memory of its own only has the former name of the one this memory belongs to', async () => {
    const renamed = { ...voyage, sources: { [at(3)]: voyage.sources[at(0)] } }, its = memoryOf('its', 'Nira · main', at(0), mountain);
    const options = { ...sharing, links: { [at(0)]: 'its', [at(3)]: 'voyage' } };
    await used(renamed, { ...options, memories: [voyage, its], chats: { ...here, [at(0)]: { chat: mountain } } }, false);
    await used(renamed, { ...options, memories: [voyage, { ...voyage, id: 'its' }], chats: { ...here, [at(0)]: { chat: story } } }, false);
    // Unless this one fits it better.
    const lesser = memoryOf('its', 'Nira · main', at(0), story, 2);
    for (const chat of [story, changed(story, 10)]) await used(renamed, {
        ...options, memories: [voyage, lesser], chats: { ...here, [at(0)]: { chat } },
    }, true);
    // It is also what made a memory set aside.
    const aside = { ...options, links: { 'character:moved:chat:main': 'voyage', [at(0)]: 'its' }, memories: [voyage, its] };
    await used({
        ...voyage, sources: { 'character:moved:chat:main': voyage.sources[at(0)] },
    }, { ...aside, chats: { ...here, [at(0)]: { chat: story } } }, false);
    await used(voyage, { ...aside, chats: { [at(0, 'other')]: { chat: story.slice(0, 7) }, [at(0)]: { chat: story } } }, true);
});

test('under the same name, another character’s chat only uses a memory that fits it as well', async () => {
    await used(nira, { ...moved, key: at(2) }, false);
    await used(nira, { ...moved, chats: { ...moved.chats, [at(1)]: { chat: mountain } }, key: at(2) }, true);
    // If it fits neither, it stays where it is.
    await used(voyage, {
        characters: ['Nira', 'Zed'], links: { [at(0)]: 'voyage' }, memories: [voyage],
        chats: { [at(0)]: { chat: story.slice(1) }, [at(1)]: { chat: harbour } }, key: at(1),
    }, true);
});

test('a memory is moved to the present identifier of its chat, but not away from another one', async () => {
    const options = {
        characters: ['Aaron', 'Nira'], links: { [at(1)]: 'voyage' }, memories: [voyage], chats: { [at(1)]: { chat: story } }, key: at(1),
    };
    const former = (world, more) => decided(
        situation => formerIdentifier(world, situation), { ...options, ...more }, (other, right) => !other || other === right
    );
    assert.equal(await former(voyage), at(0));
    const present = memoryOf('voyage', 'Nira · main', at(1), story);
    assert.equal(await former(present), '');
    assert.equal(await former({
        ...present, corrections: [{ operations: [{ protectedThrough: { [at(7)]: 3 } }] }],
    }), at(1), 'An older version did not replace it everywhere.');
    assert.equal(await former({ ...voyage, sources: { ...voyage.sources, [at(7)]: voyage.sources[at(0)] } }), '');
    assert.equal(await former(memoryOf('voyage', 'Nira · first', at(0, 'first'), mountain)), '', 'Nothing shows that it is this chat’s.');
    // Renamed since, unless the chat with the former name still uses it.
    const renamed = {
        key: at(1, 'tale'), links: { [at(1, 'tale')]: 'voyage' }, chats: { [at(1, 'tale')]: { chat: story }, [at(1)]: { chat: story } },
    };
    assert.equal(await former(voyage, renamed), at(0));
    assert.equal(await former(voyage, { ...renamed, links: { ...renamed.links, [at(1)]: 'voyage' } }), '');
});

test('correcting a binding loses track of neither memory', () => {
    const links = { [at(0)]: 'zed', [at(1)]: 'nira' };
    correctBinding(links, at(1), nira, { bind: 'zed', owner: at(2) });
    assert.deepEqual(links, { [at(0)]: 'zed', [at(1)]: 'zed', [at(2)]: 'nira' });
    // An owner that has one is not given another.
    const bound = { [at(1)]: 'nira', [at(2)]: 'less' };
    correctBinding(bound, at(1), nira, { bind: '', owner: at(2) });
    assert.deepEqual(bound, { [at(2)]: 'less', 'character:moved:chat:main': 'nira' });
    // Without an owner it is set aside, unless there is nothing in it.
    correctBinding(links, at(2), nira, { bind: '', owner: '' });
    assert.deepEqual(links, { [at(0)]: 'zed', [at(1)]: 'zed', 'character:moved:chat:main': 'nira' });
    links[at(2)] = 'empty';
    correctBinding(links, at(2), empty('empty', 'Nira · main'), { bind: '', owner: '' });
    assert.equal(Object.values(links).includes('empty'), false);
    // Found again, it is bound under its present name. Another device can still have the former place.
    links[at(1, 'former name')] = 'nira';
    restoreBinding(links, at(2), 'nira');
    assert.deepEqual(links, { [at(0)]: 'zed', [at(1)]: 'zed', [at(2)]: 'nira' });
});

const renaming = (avatar, more) => ({
    avatarId: avatar && `${avatar}.png`, oldFileName: 'main.jsonl', newFileName: 'renamed.jsonl', ...more,
});
// Without reading it, only the one binding that names this very chat is followed. Opening the chat checks it then.
const renamedTo = (event, options) => decided(situation => renamedBinding(event, situation), options,
    (other, right) => !other || other.id === right?.id || !other.world && other.keys.join() === at(0));

test('a renamed chat keeps its own memory, whatever is bound to its place', async () => {
    const chats = { [at(1, 'renamed')]: { chat: harbour, copy: zed }, [at(2)]: moved.chats[at(2)] };
    for (const key of [at(1, 'renamed'), at(2)]) for (const copies of both) {
        const { key: next, id, keys, from } = await renamedTo(renaming('Zed'), { ...moved, chats, key, copies });
        assert.deepEqual({ next, id, keys, from }, { next: at(1, 'renamed'), id: 'zed', keys: [at(0)], from: at(0) });
    }
    // An edited chat still has more of it than any other.
    const edited = await renamedTo(renaming('Zed'), {
        ...moved, chats: { ...chats, [at(1, 'renamed')]: { chat: changed(harbour, 9) } }, key: at(1, 'renamed'),
    });
    assert.equal(edited.id, 'zed');
    // Older copies at former places go along with it, but not what is bound under another name, or another character's.
    const older = { ...zed, id: 'older' };
    const olgas = memoryOf('olgas', 'Olga · main', at(3), conversation(9, 'The garden'));
    const links = { ...moved.links, [at(7)]: 'older', [at(1, 'branch')]: 'older', [at(3)]: 'olgas', 'group:7:chat:main': 'older' };
    const all = await renamedTo(renaming('Zed'), {
        ...moved, characters: [...moved.characters, 'Olga'], chats: { ...chats, [at(3)]: { chat: conversation(9, 'The garden') } }, links,
        memories: [zed, nira, older, olgas], key: at(2),
    });
    assert.deepEqual([all.id, all.keys], ['zed', [at(0), at(7)]]);
});

// Zed’s chat was at another place when its memory was made, and has a new name now.
const renamed = { [at(1, 'renamed')]: { chat: harbour } }, unnoticed = { ...moved, chats: renamed, copies: false, key: at(1, 'renamed') };

test('of several memories under its old name, a renamed chat takes the one its file names, then the one with most of it, then the one at its present place', async () => {
    const less = memoryOf('less', 'Zed · main', at(1), harbour, 2);
    const equal = { ...zed, id: 'equal' };
    const options = { ...unnoticed, memories: [zed, less, equal] };
    const chosen = async more => (await renamedTo(renaming('Zed'), { ...options, ...more })).id;
    assert.equal(await chosen({
        links: { [at(0)]: 'zed', [at(7)]: 'less' }, chats: { [at(1, 'renamed')]: { chat: harbour, copy: less } }, copies: true,
    }), 'less');
    assert.equal(await chosen({ links: { [at(7)]: 'less', [at(0)]: 'zed' } }), 'zed');
    assert.equal(await chosen({ links: { [at(7)]: 'equal', [at(1)]: 'zed' } }), 'zed');
    // What another chat with that name keeps does not make it unsure.
    assert.equal(await chosen({ links: { [at(0)]: 'equal', [at(1)]: 'less' }, chats: { ...renamed, [at(0)]: { chat: harbour } } }), 'less');
});

test('a chat that still exists under the old name keeps what fits it as well', async () => {
    assert.equal(await renamedTo(renaming('Zed'), { ...unnoticed, chats: { ...renamed, [at(0)]: { chat: harbour } } }), null);
    const { id, keys } = await renamedTo(renaming('Zed'), { ...unnoticed, chats: { ...renamed, [at(0)]: { chat: mountain } } });
    assert.deepEqual([id, keys], ['zed', [at(0)]]);
});

test('a renamed chat does not take the identifier of another one out of a memory', async () => {
    const own = zed.sources[at(0)];
    for (const [sources, expected] of [
        [{ [at(0)]: own }, at(0)], [{ [at(0)]: own, [at(0, 'other')]: own }, ''], [{ [at(0, 'original')]: own }, ''],
    ]) {
        const { id, from } = await renamedTo(renaming('Zed'), { ...unnoticed, links: { [at(0)]: 'zed' }, memories: [{ ...zed, sources }] });
        assert.deepEqual([id, from], ['zed', expected]);
    }
});

test('without proof, a renamed chat only takes the binding that names this very chat', async () => {
    const greeting = { chat: conversation(1, 'Hello') }, world = empty('empty', 'Zed · main');
    const options = {
        characters: ['Zed', 'Nira'], links: { [at(0)]: 'empty' }, memories: [world], chats: { [at(0, 'renamed')]: greeting },
        key: at(0, 'renamed'),
    };
    assert.equal((await renamedTo(renaming('Zed'), options)).id, 'empty');
    assert.equal(await renamedTo(renaming('Zed'), { ...options, links: { [at(1)]: 'empty' } }), null);
    assert.equal(await renamedTo(renaming('Zed'), {
        ...options, links: { [at(0)]: 'nira' }, memories: [nira], chats: { ...options.chats, [at(1)]: { chat: mountain } },
    }), null);
    // That is enough if the memory cannot be read now, but not if another chat can claim it.
    const unreadable = { ...options, memories: [{ ...world, unreadable: true }] };
    const { id, keys } = await renamedTo(renaming('Zed'), unreadable);
    assert.deepEqual([id, keys], ['empty', [at(0)]]);
    // It is not settled if there is no such binding, or another one as well, or if the chat itself cannot be read.
    for (const more of [
        { links: { [at(1)]: 'empty' } }, { links: { [at(0)]: 'empty', [at(1)]: 'nira' } },
        { links: { [at(1)]: 'empty' }, memories: [world], chats: { [at(0, 'renamed')]: null }, key: at(1) },
    ]) {
        await assert.rejects(renamedBinding(renaming('Zed'), situation({ ...unreadable, ...more })), /did not say which chats/u);
    }
    const claimed = {
        ...options, characters: ['Zed', 'Zed'], memories: [{ ...zed, id: 'empty' }],
        chats: { ...options.chats, [at(1)]: { chat: harbour } },
    };
    assert.equal(await renamedBinding(renaming('Zed'), situation(claimed)), null);
    // Neither does one whose character or names are not known.
    for (const event of [
        renaming('Olga'), renaming(''), renaming('Zed', { newFileName: '' }), renaming('Zed', { oldFileName: 'other' }),
    ]) assert.equal(await renamedTo(event, options), null);
    // A group has its name for itself, whatever is in its chat now, and has nothing to do with a character's.
    const group = await renamedTo({ groupId: '42', oldFileName: 'main', newFileName: 'renamed' }, {
        ...options, links: { [at(0)]: 'empty', 'group:42:chat:main': 'zed' }, memories: [world, zed],
        chats: { 'group:42:chat:renamed': { chat: story } },
    });
    assert.deepEqual([group.key, group.id, group.keys], ['group:42:chat:renamed', 'zed', ['group:42:chat:main']]);
});

const leaves = async (file, options, owner = '', kind = 'character') => {
    const { keys, worlds, aside } = await decided(situation => leftByDeletedChat(file, kind, owner, situation), options,
        (other, right) => other.worlds.every(({ id }) => right.worlds.some(world => world.id === id)));
    return { keys: keys.sort(), worlds: worlds.map(({ id }) => id), aside };
};

test('a deleted chat only takes its own memory with it, wherever the others are now', async () => {
    for (const owner of ['Zed', '']) {
        const { [at(1)]: gone, ...chats } = moved.chats;
        assert.deepEqual(await leaves('main', { ...moved, chats, key: at(2) }, owner), { keys: [at(0)], worlds: ['zed'], aside: [] });
    }
    // Its chat never had a memory. The one at its place is another character's, whose chat can also have another name now.
    const { [at(1)]: gone, ...chats } = moved.chats;
    for (const others of [chats, { [at(2, 'tale')]: chats[at(2)] }]) {
        assert.deepEqual(await leaves('main', {
            ...moved, links: { [at(1)]: 'nira' }, chats: others, key: at(2),
        }, 'Zed'), { keys: [], worlds: [], aside: [] });
    }
    // Its character is gone as well, and with it the place in the list, and all of its chats.
    const characters = ['Aaron', 'Nira'];
    const without = { ...moved, characters, chats: { [at(1)]: moved.chats[at(2)] }, key: at(1) };
    const second = { ...zed, id: 'second' };
    assert.deepEqual(await leaves('main', without), { keys: [at(0)], worlds: ['zed'], aside: [] });
    assert.deepEqual(await leaves('main', {
        ...without, links: { [at(0)]: 'zed', [at(7)]: 'second' }, memories: [zed, second],
    }), { keys: [at(0), at(7)], worlds: ['zed', 'second'], aside: [] });
});

test('what is left of a deleted chat is recognised without a character’s name, and does not include what another chat claims', async () => {
    const world = { ...voyage, name: 'Former name · main' };
    const options = {
        characters: ['Nira', 'Zed'], links: { [at(0)]: 'voyage', 'group:7:chat:main': 'other' }, memories: [world, { ...zed, id: 'other' }],
        key: at(0, 'other'),
    };
    assert.deepEqual(await leaves('main', { ...options, chats: {} }, 'Nira'), { keys: [at(0)], worlds: ['voyage'], aside: [] });
    // Without its first message nothing fits. Its title still names the character.
    const shifted = { ...options, memories: [{ ...voyage, name: 'Zed · main' }], chats: { [at(1)]: { chat: story.slice(1) } } };
    for (const owner of ['Nira', 'Zed']) assert.deepEqual(await leaves('main', shifted, owner), { keys: [], worlds: [], aside: [] });
    // One that was set aside under another name as well is still needed there.
    const aside = { ...options, links: { [at(0)]: 'voyage', 'character:moved:chat:tale': 'voyage' }, chats: {} };
    assert.deepEqual(await leaves('main', aside, 'Nira'), { keys: [at(0)], worlds: [], aside: [] });
});

test('nothing is taken for a deleted chat’s while it is not known which chats there are', async () => {
    await assert.rejects(leaves('main', { ...moved, chats: { ...moved.chats, [at(1)]: null }, key: at(2) }), /did not say which chats/u);
});

test('a deleted chat does not take the memory of one that had its name before', async () => {
    // Both are Nira’s. The older one was renamed unnoticed.
    const older = memoryOf('older', 'Nira · main', at(0), story), recent = memoryOf('recent', 'Nira · main', at(1), mountain);
    const options = {
        characters: ['Aaron', 'Nira'], links: { [at(0)]: 'older', [at(1)]: 'recent' }, memories: [older, recent],
        chats: { [at(1, 'tale')]: { chat: story } }, key: at(1, 'tale'),
    };
    assert.deepEqual(await leaves('main', options, 'Nira'), { keys: [at(0), at(1)], worlds: ['recent'], aside: ['older'] });
    // What was set aside already is not touched.
    const aside = { ...options, links: { 'character:moved:chat:main': 'older', [at(1)]: 'recent' } };
    assert.deepEqual(await leaves('main', aside, 'Nira'), { keys: [at(1)], worlds: ['recent'], aside: [] });
    // From the start page SillyTavern does not tell whose chat it was. It could have been either's.
    assert.deepEqual(await leaves('main', {
        ...moved, chats: { [at(2, 'tale')]: moved.chats[at(2)] }, key: at(2, 'tale'),
    }), { keys: [], worlds: [], aside: [] });
});

test('a deleted chat lets go of a memory that another one uses, and of a binding without a memory', async () => {
    const options = {
        characters: ['Nira'], links: { [at(0)]: 'voyage', [at(0, 'other')]: 'voyage', [at(7)]: 'gone' }, memories: [voyage],
        key: at(0, 'other'),
    };
    assert.deepEqual(await leaves('main', {
        ...options, chats: { [at(0, 'other')]: { chat: story } },
    }, 'Nira'), { keys: [at(0), at(7)], worlds: [], aside: [] });
    assert.deepEqual(await leaves('main', { ...options, chats: {} }, 'Nira'), { keys: [at(0), at(7)], worlds: ['voyage'], aside: [] });
    // Another chat with that name does not change this, unless the binding is its own.
    assert.deepEqual(await leaves('main', {
        ...options, characters: ['Nira', 'Zed'], chats: { [at(1)]: { chat: harbour } },
    }, 'Nira'), { keys: [at(0), at(7)], worlds: ['voyage'], aside: [] });
    assert.deepEqual(await leaves('main', {
        ...options, characters: ['Nira', 'Zed'], links: { [at(1)]: 'gone' }, chats: { [at(1)]: { chat: harbour } },
    }, 'Nira'), { keys: [], worlds: [], aside: [] });
});

test('a group chat takes its memory with it, unless it still exists', async () => {
    const key = 'group:42:chat:group chat';
    const world = memoryOf('group', 'Travellers · group chat', key, story);
    const options = { characters: ['Nira'], links: { [key]: 'group' }, memories: [world], key: at(0) };
    assert.deepEqual(await leaves('group chat', { ...options, chats: {} }, '', 'group'), { keys: [key], worlds: ['group'], aside: [] });
    for (const chat of [{ chat: story }, null]) assert.deepEqual(
        await leaves('group chat', { ...options, chats: { [key]: chat } }, '', 'group'), { keys: [], worlds: [], aside: [] }
    );
});

test('the storage review only lists what a chat has replaced with something better', async () => {
    const review = options => decided(
        presentBindings, { key: at(2), ...options }, (other, right) => Object.keys(right).every(key => key in other)
    ).then(present => Object.values(present).sort());
    // Zed’s chat was not opened since. Its memory only has a former place.
    assert.deepEqual(await review(moved), ['nira', 'zed']);
    const older = memoryOf('older', 'Nira · main', at(2), mountain, 2), links = { [at(1)]: 'zed', [at(2)]: 'nira', [at(9)]: 'older' };
    assert.deepEqual(await review({ ...moved, links, memories: [zed, nira, older] }), ['nira', 'zed']);
    assert.deepEqual(await review({
        ...moved, links, memories: [zed, nira, { ...nira, id: 'older' }],
    }), ['nira', 'zed'], 'One with the same content is of no use either.');
    assert.deepEqual(await review({ ...moved, links, memories: [zed, empty('nira', 'Nira · main'), older] }), ['nira', 'older', 'zed']);
    assert.deepEqual(await review({
        ...moved, links, memories: [zed, nira, older], chats: { ...moved.chats, [at(2)]: null },
    }), ['nira', 'older', 'zed']);
    // One that was set aside is listed once no chat with its name can claim it.
    const aside = { ...moved, links: { [at(1)]: 'zed', 'character:moved:chat:main': 'nira' } };
    const { [at(1)]: first, [at(2)]: second } = moved.chats;
    assert.deepEqual(await review(aside), ['nira', 'zed']);
    assert.deepEqual(await review({ ...aside, chats: { [at(1)]: first } }), ['zed']);
    assert.deepEqual(await review({ ...aside, chats: {} }), ['zed']);
    assert.deepEqual(await review({ ...aside, links: { 'character:moved:chat:main': 'nira' }, chats: {} }), []);
});

test('a copy is only given up if the kept memory holds all of it', () => {
    const part = { ...voyage, extractions: voyage.extractions.slice(0, 2) };
    assert.equal(holdsNothingElse(part, voyage), true);
    assert.equal(holdsNothingElse(voyage, part), false);
    assert.equal(holdsNothingElse({ ...voyage, corrections: [{ id: 'by-hand' }] }, voyage), false);
    assert.equal(holdsNothingElse({ ...voyage, chronicle: [{ id: 'parent', level: 1 }] }, voyage), false);
    // The lowest level of the Chronicle comes with the Digests.
    assert.equal(holdsNothingElse({
        ...voyage, chronicle: [{ id: 'leaf', level: 0 }, { id: 'parent', level: 1 }],
    }, { ...voyage, chronicle: [{ id: 'parent', level: 1 }] }), true);
    assert.equal(holdsNothingElse({ ...voyage, corrections: [{ id: 'by-hand' }] }, { ...voyage, corrections: [{ id: 'by-hand' }] }), true);
    assert.equal(holdsNothingElse({ ...voyage, continuation: {} }, voyage), false);
});
