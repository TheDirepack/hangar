// tests/integration/buddy-port.test.js — the one port everyone comes through.
// See buddy-hosts.js for what is real here and what is not.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const tls = require('node:tls');
const { addRepo, hosts, pair, request, restic, skip } = require('./buddy-hosts.js');

// Sends raw bytes over TLS and returns everything that comes back.
function raw(port, text, wait = 1500) {
    return new Promise((resolve) => {
        let out = '';
        const c = tls.connect({ port, host: '127.0.0.1', rejectUnauthorized: false }, () => c.write(text));
        const end = () => { c.destroy(); resolve(out); };
        c.on('data', (d) => { out += d; });
        c.on('close', end); c.on('error', end);
        setTimeout(end, wait).unref();
    });
}
const auth = (name, password) => 'Authorization: Basic ' + Buffer.from(name + ':' + password).toString('base64') + '\r\n';

test('two buddies share one port and see only their own section', { skip }, () => hosts(async (k, s) => {
    const a = pair(k, s, { name: 'Anna' });
    addRepo(s, a.repo);
    const b = pair(k, s, { name: 'Ben' });
    addRepo(s, b.repo);
    assert.notEqual(a.repo.id, b.repo.id, 'the second pairing replaced the first repository');
    const port = (r) => new URL(r.url).port;
    assert.deepEqual([port(a.repo), port(b.repo)], [String(k.port), String(k.port)]);
    for (const r of [a.repo, b.repo]) { const i = restic(s, r, ['init']); assert.equal(i.status, 0, i.stderr); }
    const theirs = b.repo.url;
    for (const [m, u] of [['GET', theirs + 'config'], ['DELETE', theirs + 'config'], ['GET', theirs + 'keys/'],
        ['GET', theirs.replace('/repo/', '/info/') + 'config'], ['GET', a.repo.url.replace('/anna/repo/', '/pair/config')],
        ['GET', a.repo.url.replace('/anna/repo/', '/')], ['POST', a.repo.url.replace('/anna/repo/', '/new/') + '?create=true']])
        assert.equal(await request(s, a.repo, m, u), 401, m + ' ' + u);
    assert.equal(await request(s, a.repo, 'GET', a.repo.url + 'config'), 200);
}));

test('strangers and malformed requests get nothing, and the port stays open for the buddy', { skip }, () => hosts(async (k, s) => {
    const { repo } = pair(k, s);
    addRepo(s, repo);
    restic(s, repo, ['init']);
    const me = auth(repo.restUser, repo.restPassword);
    const stranger = (line, more = '') => line + ' HTTP/1.1\r\nHost: x\r\n' + more + 'Connection: close\r\n\r\n';
    for (const text of [stranger('GET /'), stranger('GET /anna/repo/config'), stranger('GET /anna/repo/config', auth('anna', 'guess')),
        stranger('GET /anna/repo/config', auth('anna', '')), stranger('DELETE /anna/repo/config', auth('pair', '')),
        stranger('GET /metrics'), stranger('POST /anna/repo/?create=true'), stranger('GET /../../etc/shadow'),
        'X'.repeat(200000), '\x00\xff\x16\x03\r\n\r\n', '']) {
        const got = await raw(k.port, text, 900);
        assert.ok(got === '' || /^HTTP\/1.1 (4\d\d|30[17]) /.test(got), JSON.stringify(text.slice(0, 60)) + ' got ' + got.slice(0, 60));
    }
    // Paths that climb out, with the right password.
    for (const path of ['/anna/repo/../../../etc/shadow', '/anna/repo/%2e%2e/%2e%2e/%2e%2e/etc/shadow', '/anna/repo//etc/passwd'])
        assert.doesNotMatch(await raw(k.port, stranger('GET ' + path, me)), /^HTTP\/1.1 200|root:/);
    const idle = Array.from({ length: 60 }, (_x, i) => i % 2 ? net.connect(k.port, '127.0.0.1')
        : tls.connect({ port: k.port, host: '127.0.0.1', rejectUnauthorized: false }));
    idle.forEach((c) => c.on('error', () => {}));
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(await request(s, repo, 'GET', repo.url + 'config'), 200, 'the buddy cannot get in any more');
    idle.forEach((c) => c.destroy());
}));

test('a pause and an unpairing work at once, and only for that buddy', { skip }, () => hosts(async (k, s) => {
    const a = pair(k, s, { name: 'Anna' });
    addRepo(s, a.repo);
    const b = pair(k, s, { name: 'Ben' });
    addRepo(s, b.repo);
    const status = (r) => request(s, r, 'GET', r.url.replace('/repo/', '/info/') + 'config').catch(() => 'closed');
    assert.deepEqual([await status(a.repo), await status(b.repo)], [200, 200]);
    k.buddy(['update', a.id], { paused: true });
    assert.deepEqual([await status(a.repo), await status(b.repo)], [401, 200]);
    k.buddy(['update', a.id], { paused: false });
    assert.equal(await status(a.repo), 200);
    k.buddy(['remove', a.id], { data: 'delete' });
    assert.deepEqual([await status(a.repo), await status(b.repo)], [401, 200]);
}));
