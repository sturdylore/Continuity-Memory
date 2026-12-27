import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { init } from '../plugin/index.js';
import { waitForStorageMaintenance } from '../plugin/shard-retention.js';

// The extension's requests get the plugin's real answers here, except where a
// test says that something else answers in its place.
async function connected(t) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cm-plugin-answers-')), routes = [], instead = { answer: null };
    t.after(async () => {
        await waitForStorageMaintenance({ root: path.join(root, 'continuity-memory') });
        await fs.rm(root, { recursive: true, force: true });
    });
    const add = method => (route, handler) => routes.push({
        method, handler, match: new RegExp(`^${route.replaceAll('/', '\\/').replaceAll(/:(\w+)/gu, '(?<$1>[^/]+)')}$`, 'u'),
    });
    await init({ get: add('GET'), put: add('PUT'), post: add('POST'), delete: add('DELETE') }, { syncExtension: false });
    const scope = vm.createContext({ getRequestHeaders: () => ({}), localRequest: async (url, { method = 'GET', body } = {}) => {
        const answer = (status, text) => ({ response: { ok: status < 400, status, statusText: '' }, text });
        if (instead.answer) return answer(...instead.answer);
        const name = url.replace('/api/plugins/continuity-memory', '');
        const { handler, match } = routes.find(route => route.method === method && route.match.test(name));
        return new Promise(resolve => {
            let status = 200;
            handler({ body: body ? JSON.parse(body) : {}, params: match.exec(name).groups || {}, query: {}, user: { directories: { root } } }, {
                status(value) { status = value; return this; },
                json(value) { resolve(answer(status, JSON.stringify(value))); },
            });
        });
    } });
    const source = readFileSync(new URL('../extension/api.js', import.meta.url), 'utf8');
    vm.runInContext(source.match(/^const (?:BASE|ONE_ITEM_ROUTE) = .*$/gmu).join('\n'), scope);
    vm.runInContext(source.match(/^async function request\([^]*?^}/m)[0], scope);
    return { instead, ask: (url, method, body) => scope.request(url, { method, ...body && { body: JSON.stringify(body) } }) };
}

test('only the plugin itself can say that a memory does not exist, or that it was saved', async t => {
    const { ask, instead } = await connected(t);
    const { world } = await ask('/worlds', 'POST', { name: 'Nira · main' }), own = `/worlds/${world.id}`;
    assert.equal((await ask(own)).world.name, 'Nira · main');
    assert.equal((await ask(own, 'PUT', world)).world.revision, 1);
    await assert.rejects(ask(own, 'PUT', world), { status: 409, message: /Revision conflict/u });
    await assert.rejects(ask('/worlds/gone'), { status: 404, message: 'World not found' });
    await assert.rejects(ask('/extraction-jobs/gone'), { status: 404, message: /job not found/u });
    // A proxy while SillyTavern restarts, a sign-in page, or nothing at all.
    for (const answer of [
        [404, '404 page not found'], [404, '<!DOCTYPE html><title>Not found</title>'], [200, '<html>Please sign in</html>'],
        [200, ''], [200, '{}'], [200, 'null'], [200, '{"error":true}'],
    ]) {
        instead.answer = answer;
        for (const request of [[own], [own, 'PUT', world], [own, 'DELETE', {}], ['/extraction-jobs/1']]) {
            await assert.rejects(ask(...request), { status: 502, message: /server plugin did not answer/u }, String(answer));
        }
    }
    instead.answer = null;
    assert.equal((await ask(own)).world.revision, 1);
    await ask(own, 'DELETE', {});
    await assert.rejects(ask(own), { status: 404 });
});

test('other failures keep their status, and a plugin without a route is noticed as before', async t => {
    const { ask, instead } = await connected(t);
    for (const status of [401, 403, 500, 503]) {
        instead.answer = [status, 'No'];
        await assert.rejects(ask('/worlds/any'), { status, message: 'No' });
    }
    instead.answer = [404, '<!DOCTYPE html><title>Not found</title>'];
    for (const route of ['/health', '/storage-usage', '/storage-policy', '/worlds']) await assert.rejects(ask(route), { status: 404 });
    instead.answer = [200, '<html>Please sign in</html>'];
    await assert.rejects(ask('/health'), { status: 502 });
});
