import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { claim, createChatLookup, unknownPlace } from '../extension/chat-lookup.js';
import { collectFingerprintMessages, fingerprintMessage } from '../extension/message-digest.js';

const LIST = '/api/characters/chats', CARD = '/api/characters/get', CHAT = '/api/chats/get', GROUP_CHAT = '/api/chats/group/get';
const nira = { name: 'Nira', avatar: 'Nira.png', chat_size: 100 }, key = 'character:0:chat:main';
const reply = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });
const missing = reply(undefined, 404);

// What SillyTavern answers is given here. Whether it still answers that way is
// for an actual server to say, in the last test.
function lookup(answers, characters = [nira]) {
    const asked = [];
    return { asked, ...createChatLookup({ characters, getRequestHeaders: () => ({}) }, async (url, { body }) => {
        asked.push([url, JSON.parse(body)]);
        if (!answers[url]) throw new Error(`Unexpected request: ${url}`);
        return typeof answers[url] === 'function' ? answers[url](JSON.parse(body)) : answers[url];
    }) };
}

test('a chat exists if SillyTavern lists its file', async () => {
    const list = { [LIST]: reply([{ file_name: 'main.jsonl', file_id: 'main' }, { file_name: 'Zoë.jsonl', file_id: 'Zoë' }]) };
    assert.equal(await lookup(list).exists(key), true);
    assert.equal(await lookup(list).exists('character:0:chat:other'), false);
    // Some file systems do not tell these apart.
    assert.equal(await lookup(list).exists('character:0:chat:Main'), true);
    assert.equal(await lookup(list).exists('character:0:chat:Zoe\u0308'), true);
    assert.deepEqual(await lookup(list).named('main'), { keys: [key], complete: true });
    assert.deepEqual(await lookup(list, [nira, { ...nira, avatar: 'Zed.png' }]).named('main', (character, place) => place === 1), {
        keys: ['character:1:chat:main'], complete: true,
    });
    // Nothing has to be asked about a place that no character has.
    const places = lookup({});
    assert.deepEqual([
        await places.exists('character:5:chat:main'), await places.exists('character:moved:chat:main'),
        await places.exists('character:unknown:chat:main'), await places.exists('something else'),
    ], [false, false, null, null]);
    // Before the characters are loaded, nothing is known.
    assert.equal(await lookup({}, []).exists(key), null);
    assert.deepEqual(await lookup({}, []).named('main'), { keys: [], complete: false });
});

test('a stored chat tells its messages, also hidden ones, and the memory in its file', async () => {
    const messages = [
        { name: 'Nira', is_user: false, mes: 'Hello.' }, { name: 'You', is_user: true, is_system: true, mes: 'Hidden since.' },
    ];
    const header = { user_name: 'You', chat_metadata: { continuityMemory: { world: { id: 'memory' } } } };
    const stored = lookup({ [CHAT]: reply([header, ...messages]) });
    const chat = await stored.chat(key);
    assert.deepEqual(chat.messages.map(({ index, text }) => [index, text]), [[0, 'Hello.'], [1, 'Hidden since.']]);
    assert.deepEqual([chat.memory, chat.name, chat.stored], [{ id: 'memory' }, 'Nira', true]);
    assert.deepEqual(stored.asked, [[CHAT, { ch_name: 'Nira', file_name: 'main', avatar_url: 'Nira.png' }]]);
    // Old files have no header.
    assert.equal((await lookup({ [CHAT]: reply(messages) }).chat(key)).messages.length, 2);
    // The file of a group chat has a name of its own.
    const groups = { main: [header, ...messages], new: [header] }, group = lookup({ [GROUP_CHAT]: ({ id }) => reply(groups[id] || []) });
    assert.deepEqual([
        await group.exists('group:7:chat:main'), await group.exists('group:7:chat:new'), await group.exists('group:7:chat:other'),
    ], [true, true, false]);
});

test('without a chat folder a character has no chats, unless reading it may have failed', async () => {
    // SillyTavern gives the same answer for both.
    const error = reply({ error: true }), exists = (character, card) => lookup({ [LIST]: error, [CARD]: card }, [character]).exists(key);
    assert.equal(await exists({ ...nira, chat_size: 0 }), false);
    assert.equal(await exists(nira, reply({})), null);
    assert.equal(await exists(nira, reply(undefined, 500)), null);
    assert.equal(await exists(nira, missing), false, 'The character was deleted.');
    assert.equal(await exists({ ...nira, chat_size: undefined }, reply({})), null);
});

test('any other answer counts as unknown, never as a chat that is gone', async () => {
    const noJson = { ok: true, status: 200, json: async () => { throw new SyntaxError('Unexpected token <'); } };
    const failures = {
        'no connection': () => { throw new TypeError('Failed to fetch'); },
        'a server error': reply([], 500),
        'a missing endpoint': missing,
        'a login page': noJson,
    };
    const lists = {
        ...failures,
        nothing: reply(null),
        'an object': reply({}),
        'another object': reply({ chats: [] }),
        names: reply(['main.jsonl']),
        'another field': reply([{ file: 'main.jsonl' }]),
        'no name': reply([{ file_name: '' }]),
        numbers: reply([{ file_name: 5 }]),
        'a damaged entry': reply([{ file_name: 'other.jsonl' }, {}]),
    };
    for (const [what, answer] of Object.entries(lists)) for (const characters of [[nira], [{ ...nira, chat_size: 0 }]]) {
        assert.equal(await lookup({ [LIST]: answer }, characters).exists(key), null, what);
        assert.deepEqual(await lookup({ [LIST]: answer }, characters).named('main'), { keys: [], complete: false }, what);
    }
    const chats = {
        ...failures, 'an object': reply({}),
        'messages in another form': reply([{ chat_metadata: {} }, { text: 'Hello.' }, { text: 'Hi.' }]),
    };
    for (const [what, answer] of Object.entries(chats)) {
        assert.equal(await lookup({ [CHAT]: answer }).chat(key), null, what);
        assert.equal(await lookup({ [GROUP_CHAT]: answer }).exists('group:7:chat:main'), null, what);
    }
});

test('SillyTavern is asked once about every character, however many chats are looked at', async () => {
    const characters = Array.from({ length: 30 }, (_, place) => ({ ...nira, avatar: `${place}.png` }));
    let running = 0, most = 0;
    const many = lookup({ [LIST]: async () => {
        most = Math.max(most, ++running);
        await new Promise(resolve => setImmediate(resolve));
        running--;
        return reply([{ file_name: 'main.jsonl' }]);
    } }, characters);
    assert.equal((await many.named('main')).keys.length, 30);
    assert.equal((await many.named('other')).keys.length, 0);
    assert.equal(await many.exists(key), true);
    assert.equal(many.asked.length, 30);
    assert.ok(most <= 4, 'Its other requests need connections, too.');
});

const written = (count, topic) => collectFingerprintMessages(Array.from(
    { length: count }, (_, at) => ({ name: 'Nira', mes: `${topic} ${at}.` })
));
const processed = messages => ({ processedMessages: messages.map(message => ({
    index: message.index, fingerprint: fingerprintMessage(message),
})) });

test('a greeting that two chats have in common does not make a memory theirs', () => {
    const messages = written(6, 'Line'), memory = { id: 'memory', name: 'Nira · main', sources: { [key]: processed(messages) } };
    const chat = { messages: messages.slice(0, 2), memory: null, name: 'Zed' };
    assert.equal(claim(memory, chat), -1);
    assert.equal(claim(memory, { ...chat, messages: messages.slice(0, 3) }), 3);
    // What only suggests it counts less than any message.
    assert.equal(claim(memory, { ...chat, name: 'Nira' }), 0);
    assert.equal(claim(memory, { ...chat, memory: { id: 'memory' } }), 0);
    assert.equal(claim({ id: 'empty', name: 'Nira · main', sources: {} }, chat), 0);
    // A memory of no more than these two messages is theirs.
    assert.equal(claim({ ...memory, sources: { [key]: processed(chat.messages) } }, chat), 2);
});

test('a memory that was made from two chats counts for both', () => {
    const chats = [written(6, 'Here'), written(5, 'There')], other = 'character:0:chat:other';
    for (const sources of [[key, other], [other, key]]) {
        const [first, second] = sources[0] === key ? chats : [...chats].reverse();
        const memory = {
            id: 'memory', name: 'Nira · main',
            sources: { [sources[0]]: processed(first), [sources[1]]: processed(second), 'character:0:chat:new': processed([]) },
        };
        assert.deepEqual(chats.map(messages => claim(memory, { messages, memory: null, name: 'Zed' })), [6, 5]);
    }
});

test('memories that are set aside under the same name all keep a binding', () => {
    const links = {};
    for (const id of ['first', 'second', 'third']) links[unknownPlace(links, 'main')] = id;
    assert.deepEqual(links, {
        'character:moved:chat:main': 'first', 'character:moved-2:chat:main': 'second', 'character:moved-3:chat:main': 'third',
    });
});

// CM_ST_ROOT=/path/to/SillyTavern npm test
// Starts that SillyTavern with a data folder and a configuration of its own.
test('an actual SillyTavern server answers the way the lookup expects', { skip: !process.env.CM_ST_ROOT, timeout: 180_000 }, async t => {
    const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'cm-sillytavern-'));
    const port = await new Promise(resolve => { const free = createServer().listen(
        0, '127.0.0.1', () => { const { port } = free.address(); free.close(() => resolve(port)); }
    ); });
    const dataRoot = path.join(folder, 'data');
    await fs.mkdir(dataRoot);
    const options = {
        dataRoot, configPath: path.join(folder, 'config.yaml'), port, listen: false, whitelist: false,
        disableCsrf: true, browserLaunchEnabled: false,
    };
    const server = spawn(process.execPath, [
        'server.js', ...Object.entries(options).flatMap(([name, value]) => [`--${name}`, String(value)]),
    ], { cwd: process.env.CM_ST_ROOT, stdio: 'ignore' });
    const stopped = new Promise(resolve => server.once('exit', resolve));
    t.after(async () => {
        server.kill();
        await stopped;
        await fs.rm(folder, { recursive: true, force: true, maxRetries: 5 });
    });
    const headers = { 'Content-Type': 'application/json' };
    const ask = (url, request) => fetch(`http://127.0.0.1:${port}${url}`, request);
    const send = async (url, body = {}) => {
        const response = await ask(url, { method: 'POST', headers, body: JSON.stringify(body) });
        assert.ok(response.ok, `${url}: ${response.status}`);
        return response;
    };
    while (!await ask('/version').then(response => response.ok, () => false)) {
        assert.equal(server.exitCode, null, 'The server did not start.');
        await new Promise(resolve => setTimeout(resolve, 250));
    }

    // It comes with a character that has not chatted yet.
    const listed = async () => (await send('/api/characters/all')).json();
    const real = characters => createChatLookup({ characters, getRequestHeaders: () => headers }, ask);
    const fresh = await listed(), [{ name, avatar }] = fresh;
    assert.equal(await real(fresh).exists(key), false);

    const chat = [
        { user_name: 'You', character_name: name, chat_metadata: { continuityMemory: { world: { id: 'memory' } } } },
        { name, is_user: false, mes: 'Hello.' }, { name: 'You', is_user: true, mes: 'Hi.' },
    ];
    await send('/api/chats/save', { ch_name: name, file_name: 'main', avatar_url: avatar, chat });
    await send('/api/chats/group/save', { id: 'group chat', chat });
    const characters = await listed(), stored = real(characters);
    assert.ok(characters[0].chat_size > 0);
    assert.deepEqual([await stored.exists(key), await stored.exists('character:0:chat:other')], [true, false]);
    assert.deepEqual(await stored.named('main'), {
        keys: characters.map((character, place) => `character:${place}:chat:main`).slice(0, 1), complete: true,
    });
    const { messages, memory } = await stored.chat(key);
    assert.deepEqual([messages.map(message => message.text), memory], [['Hello.', 'Hi.'], { id: 'memory' }]);
    assert.deepEqual([await stored.exists('group:7:chat:group chat'), await stored.exists('group:7:chat:other')], [true, false]);

    // The list that extensions have still contains a character while it is being deleted.
    await send('/api/characters/delete', { avatar_url: avatar, delete_chats: true });
    assert.equal(await real(characters).exists(key), false);
});
