// tests/integration/buddy-relay.test.js — the only way from restic to a buddy.
// See buddy-hosts.js for what is real here and what is not.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const Repos = require('../../js/core/repos.js');
const Restic = require('../../js/engine/restic.js');
const { LIBEXEC, addRepo, backup, hosts, pair, restic, skip, snapshots } = require('./buddy-hosts.js');

const HELPER = path.join(LIBEXEC, 'hangar-buddy');
const NOWHERE = /^rest:http\+unix:\/\/\/run\/hangar-buddy\/relay:\/[a-z0-9-]+\/repo\/$/;

// The command as the page builds it, with the helper of this checkout.
function command(s, repo, op, opts) {
    const o = { repoUrl: Repos.buildUrl(repo), passwordFile: s.at('etc/repos/' + repo.id + '.key'), ...Repos.spawnEnv(repo), ...opts };
    const argv = (o.relay || []).concat(['restic'], Restic.buildArgs(op, o));
    argv[argv.indexOf('--cache-dir') + 1] = s.at('cache');
    if (o.relay) argv[0] = HELPER;
    return { argv, env: { ...s.env, ...Object.fromEntries(o.environ.map((e) => [e.slice(0, e.indexOf('=')), e.slice(e.indexOf('=') + 1)])) } };
}
function page(s, repo, op, opts) {
    const c = command(s, repo, op, opts);
    return spawnSync(c.argv[0], c.argv.slice(1), { env: c.env, encoding: 'utf8', timeout: 60000 });
}
const until = async (what, fn) => {
    for (let i = 0; i < 100; i++) { if (await fn()) return; await new Promise((r) => setTimeout(r, 100)); }
    assert.fail('timed out: ' + what);
};
const nothingLeft = (s) => until('the relay is gone', () => !fs.readdirSync(s.at('run/helper')).some((f) => f.startsWith('relay-')));

// The same buddy, now with other plans: everything goes through bad-keeper.py.
async function turnsBad(k, s, repo, methods, fn) {
    const h = k.json('etc/buddy/_host.json');
    fs.writeFileSync(k.at('c.pem'), h.tlsCert);
    fs.writeFileSync(k.at('k.pem'), h.tlsKey);
    const log = k.at('inside.log');
    fs.writeFileSync(log, '');
    const bad = spawn('python3', [path.join(__dirname, 'bad-keeper.py'), k.at('c.pem'), k.at('k.pem'), String(k.port), methods, log],
        { stdio: ['ignore', 'pipe', 'inherit'] });
    try {
        const port = await new Promise((r) => bad.stdout.once('data', (d) => r(String(d).trim())));
        const there = { ...repo, url: repo.url.replace(':' + k.port + '/', ':' + port + '/') };
        s.write('etc/repos/' + repo.id + '.json', there);
        await fn(there, () => fs.readFileSync(log, 'utf8'));
    } finally { bad.kill(); s.write('etc/repos/' + repo.id + '.json', repo); }
}

test('back up, check, look and restore, by the timer and from the page', { skip }, () => hosts(async (k, s) => {
    const { repo } = pair(k, s);
    addRepo(s, repo);
    assert.match(Repos.buildUrl(repo), NOWHERE);
    const made = page(s, repo, 'init');
    assert.equal(made.status, 0, made.stderr);
    const data = crypto.randomBytes(30 << 20);
    fs.writeFileSync(s.at('src/file'), data);
    for (let i = 0; i < 2; i++) { const r = backup(s); assert.equal(r.status, 0, r.stderr); }
    assert.equal(s.json('state/nightly.json').missing, undefined);
    const list = page(s, repo, 'snapshots');
    assert.equal(JSON.parse(list.stdout).length, 1);
    const check = page(s, repo, 'check', { readDataSubset: '100%' });
    assert.equal(check.status, 0, check.stderr);
    const r = page(s, repo, 'restore', { snapshot: 'latest', target: s.at('out') });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(fs.readFileSync(path.join(s.at('out'), s.at('src/file'))).equals(data));
    assert.ok(!command(s, repo, 'snapshots').argv.join(' ').includes(repo.restPassword), 'the password is on the command line');
    await nothingLeft(s);
}));

test('whatever the buddy answers, restic asks nobody else', { skip }, () => hosts(async (k, s) => {
    const { repo } = pair(k, s);
    addRepo(s, repo);
    restic(s, repo, ['init']);
    fs.writeFileSync(s.at('src/f'), 'one');
    assert.equal(backup(s).status, 0);
    await turnsBad(k, s, repo, 'DELETE,GET,HEAD', async (there, inside) => {
        // The danger is real: restic itself goes where it is sent.
        spawnSync('timeout', ['-s', 'INT', '4', 'restic', '-r', 'rest:' + there.url, '--no-lock', '--password-file', s.at('etc/repos/' + repo.id + '.key'),
            '--no-cache', 'snapshots'], { env: command(s, there, 'snapshots').env });
        assert.match(inside(), / \/admin/, 'this test does not test anything');
    });
    await turnsBad(k, s, repo, 'DELETE', async (there, inside) => {
        fs.writeFileSync(s.at('src/f'), 'two');
        const child = spawn(path.join(LIBEXEC, 'hangar-run'), ['nightly'], { env: s.env, stdio: 'ignore', detached: true });
        await Promise.race([new Promise((r) => child.on('exit', r)), new Promise((r) => setTimeout(r, 8000))]);
        try { process.kill(-child.pid, 'SIGKILL'); } catch (e) { /* it has ended */ }
        assert.equal(inside(), '');
    });
    await turnsBad(k, s, repo, 'GET,HEAD,POST', async (there, inside) => {
        for (const op of ['snapshots', 'check', 'unlock', 'stats']) {
            const c = command(s, there, op);
            const r = spawnSync('timeout', ['-s', 'INT', '-k', '1', '3', ...c.argv], { env: c.env });
            assert.notEqual(r.status, 0);
        }
        assert.equal(inside(), '');
    });
}));

test('a command that goes past the relay reaches nobody, and the relay only its buddy', { skip }, () => hosts(async (k, s) => {
    const { repo } = pair(k, s);
    addRepo(s, repo);
    restic(s, repo, ['init']);
    const c = command(s, repo, 'snapshots');
    const direct = c.argv.slice(4);
    assert.equal(direct[0], 'restic');
    const r = spawnSync('timeout', ['-s', 'INT', '-k', '1', '3', ...direct], { env: c.env, encoding: 'utf8' });
    assert.notEqual(r.status, 0);
    // Other repositories and other commands.
    const url = Repos.buildUrl(repo);
    for (const args of [['relay', repo.id, '--', 'restic', '-r', 'rest:https://example.org/', 'snapshots'],
        ['relay', repo.id, '--', 'restic', '-r', url.replace('/anna/', '/ben/'), 'snapshots'], ['relay', repo.id, '--', 'restic', url, url]])
        s.refused(args, /does not go to the buddy/);
    s.refused(['relay', 'nobody', '--', 'restic', url], /cannot be read/);
    s.refused(['relay', repo.id, '--', 'no-such-program', url], /cannot be started/);
    // What the socket lets through.
    const ask = `import http.client, re, socket, sys
path = re.search(r"unix://(.*?):/", sys.argv[1]).group(1)
def get(method, where, **headers):
    c = http.client.HTTPConnection("x"); c.sock = socket.socket(socket.AF_UNIX); c.sock.connect(path)
    c.request(method, where, headers=headers); return c.getresponse().status
login = {"Authorization": sys.argv[2]}
print(get("GET", "/anna/repo/config", **login), get("GET", "/anna/repo/config"), get("GET", "/anna/info/config", **login),
      get("GET", "http://127.0.0.1:1/", **login), get("GET", "/anna/repo/../info/config", **login), get("CONNECT", "/anna/repo/", **login),
      get("POST", "/anna/repo/locks/x", **dict(login, **{"Transfer-Encoding": "gzip"})),
      get("POST", "/anna/repo/locks/x", **dict(login, **{"Transfer-Encoding": "chunked", "Content-Length": "5"})))`;
    const login = 'Basic ' + Buffer.from(repo.restUser + ':' + repo.restPassword).toString('base64');
    const out = s.raw(['relay', repo.id, '--', 'python3', '-c', ask, url, login]);
    assert.equal(out.stdout.trim(), '200 401 403 403 403 501 400 400', out.stderr);
    await nothingLeft(s);
}));

test('the exit code of restic stays, and a stop still removes its lock', { skip }, () => hosts(async (k, s) => {
    const { repo } = pair(k, s);
    addRepo(s, repo);
    const url = Repos.buildUrl(repo);
    assert.equal(s.raw(['relay', repo.id, '--', 'sh', '-c', 'exit 7', url]).status, 7);
    assert.equal(s.raw(['relay', repo.id, '--', 'sh', '-c', 'kill -TERM $$', url]).signal, 'SIGTERM');
    assert.equal(page(s, repo, 'snapshots').status, 10, 'no repository');
    assert.equal(page(s, repo, 'init').status, 0);
    fs.writeFileSync(s.at('src/big'), crypto.randomBytes(120 << 20));
    const locks = () => fs.readdirSync(k.at('place/hangar-buddy/serve/anna/repo/locks')).length;
    // A stop of the unit reaches every process in it.
    const c = command(s, repo, 'backup', { paths: [s.at('src')], limitUpload: 4000 });
    const child = spawn(c.argv[0], c.argv.slice(1), { env: c.env, stdio: 'ignore', detached: true });
    const end = new Promise((r) => child.on('exit', (code, signal) => r([code, signal])));
    // Not as soon as there is one: a restic that is stopped before it has the answer of the
    // server does not know that it has a lock, with a relay or without.
    const data = k.at('place/hangar-buddy/serve/anna/repo/data');
    await until('it holds a lock and works', () => fs.readdirSync(data, { recursive: true }).some((f) => /[0-9a-f]{64}$/.test(f)));
    assert.equal(locks(), 1);
    process.kill(-child.pid, 'SIGTERM');
    assert.deepEqual(await end, [130, null]);
    assert.equal(locks(), 0, 'the lock is still there');
    await nothingLeft(s);
}));

test('an older state of the copy is noticed after the next backup', { skip }, () => hosts(async (k, s) => {
    const { repo } = pair(k, s);
    addRepo(s, repo);
    s.write('etc/jobs/nightly.json', { ...s.json('etc/jobs/nightly.json'), retention: { last: 10 } });
    restic(s, repo, ['init']);
    const run = (text) => { fs.writeFileSync(s.at('src/f'), text); const r = backup(s); assert.equal(r.status, 0, r.stderr); return s.json('state/nightly.json'); };
    run('one');
    const place = k.at('place/hangar-buddy/serve/anna/repo');
    fs.cpSync(place, k.at('old'), { recursive: true });
    const second = run('two');
    assert.equal(second.missing, undefined);
    k.systemctl('stop', 'hangar-buddy-server.service');
    for (const f of fs.readdirSync(place)) fs.rmSync(path.join(place, f), { recursive: true, force: true });
    fs.cpSync(k.at('old'), place, { recursive: true });
    assert.equal(run('three').missing, second.snapshot);
    assert.equal(run('four').missing, undefined, 'it is said again and again');
    assert.equal(snapshots(s, repo).length, 3);
}));
