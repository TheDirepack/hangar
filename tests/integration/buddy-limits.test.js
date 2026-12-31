// tests/integration/buddy-limits.test.js — how much one buddy can take, how fast, and what is
// said about it. See buddy-hosts.js for what is real here and what is not.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const https = require('node:https');
const net = require('node:net');
const path = require('node:path');
const tls = require('node:tls');
const { DAY, addRepo, hosts, pair, restic, setUp, skip, snapshots } = require('./buddy-hosts.js');

const MB = 1 << 20;
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const codes = (k, name) => k.buddy(['status']).partners.find((p) => p.name === name).alerts.map((a) => a.code);

// Many requests over a few connections, as restic does it.
function client(repo) {
    const agent = new https.Agent({ keepAlive: true, maxSockets: 16 });
    const ca = fs.readFileSync(repo.caCertFile);
    const ask = (method, where, body) => new Promise((resolve) => {
        const req = https.request(repo.url + where, { method, agent, ca, auth: repo.restUser + ':' + repo.restPassword },
            (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
        req.on('error', () => resolve(0));
        req.end(body);
    });
    return { ask, put: (where, body) => ask('POST', where + sha(body), body), end: () => agent.destroy() };
}
const small = (n, from = 0) => Array.from({ length: n }, (_x, i) => Buffer.from('small ' + (from + i)));

function two(k, s, extra) {
    return ['Anna', 'Ben'].map((name, i) => {
        const x = pair(k, s, { name, ...(i ? {} : extra) });
        addRepo(s, x.repo);
        assert.equal(restic(s, x.repo, ['init']).status, 0);
        return x;
    });
}
test('whatever one buddy does, another can back up within a limit of his own, and everyone can restore', { skip }, () => hosts(async (k, s) => {
    const [a, b] = two(k, s, { spaceBytes: 200 * MB });
    for (const x of [a, b]) k.buddy(['update', x.id], { limitBytes: 100 * MB });
    fs.writeFileSync(s.at('src/f'), crypto.randomBytes(5 * MB));
    for (const x of [a, b]) assert.equal(restic(s, x.repo, ['backup', s.at('src')]).status, 0);
    const c = client(a.repo), notes = client({ ...a.repo, url: a.repo.url.replace('/repo/', '/info/') });
    const count = async (n, fn) => (await Promise.all(Array.from({ length: n }, fn))).filter((x) => x === 200).length;

    // Nothing but small notes belongs into these two, and only a few.
    const junk = crypto.randomBytes(10 * MB);
    assert.deepEqual([await c.put('locks/', junk), await notes.put('keys/', junk)], [403, 403]);
    assert.ok(await count(600, (_x, i) => c.put('locks/', Buffer.from('lock ' + i))) <= 500 + 16);
    assert.ok(await count(20, (_x, i) => notes.put('keys/', Buffer.from('note ' + i))) <= 8 + 16);
    // The same file many times at once, and gone again.
    for (let i = 0; i < 12; i++) {
        const body = crypto.randomBytes(MB);
        await count(16, () => c.put('data/', body));
        await c.ask('DELETE', 'data/' + sha(body));
    }
    // Uploads that promise a lot and never come to their end, and lists nobody reads.
    const head = (line, length) => line + ' HTTP/1.1\r\nHost: x\r\nAuthorization: Basic ' +
        Buffer.from(a.repo.restUser + ':' + a.repo.restPassword).toString('base64') + '\r\n' + (length ? 'Content-Length: ' + length + '\r\n' : '') + '\r\n';
    const held = Array.from({ length: 40 }, (_x, i) => {
        const sock = tls.connect({ port: k.port, host: '127.0.0.1', rejectUnauthorized: false }, () =>
            sock.write(i % 2 ? head('GET /anna/repo/data/') : head('POST /anna/repo/data/' + sha('x' + i), 90 * MB)));
        return sock.on('error', () => {});
    });
    await new Promise((r) => setTimeout(r, 1000));

    const works = (x) => {
        const r = restic(s, x.repo, ['restore', 'latest', '--target', s.at('out-' + x.id)]);
        assert.equal(r.status, 0, r.stderr);
    };
    fs.writeFileSync(s.at('src/g'), crypto.randomBytes(60 * MB));
    const r = restic(s, b.repo, ['backup', s.at('src')]);
    assert.equal(r.status, 0, r.stderr);
    works(b);
    held.forEach((x) => x.destroy());
    // Locks that are none disturb nobody but the one they belong to.
    for (let i = 0; i < 600; i++) await c.ask('DELETE', 'locks/' + sha('lock ' + i));
    await new Promise((r) => setTimeout(r, 1500));

    // Both now store until nothing is taken any more, down to the smallest file.
    for (const x of [a, b]) {
        const more = client(x.repo);
        for (let size = 16 * MB; size >= 16;) if (await more.put('data/', crypto.randomBytes(size)) !== 200) size >>= 2;
        more.end();
        works(x);
    }
    k.buddy(['arrived']);
    const status = k.buddy(['status']);
    assert.ok(status.host.used <= 201 * MB, 'stored ' + status.host.used / MB + ' MB of 200');
    for (const x of [a, b]) works(x);
    assert.equal(k.calls().filter((x) => x[0] === 'restart').length, 0);
    c.end(); notes.end();
}));

test('what the door has let in counts until it was looked at, and not twice', { skip }, () => hosts(async (k) => {
    setUp(k);
    const out = JSON.parse(k.python(`import os
os.makedirs(m["server_dir"]() + "/serve", exist_ok=True)
g = m["Room"].enter.__globals__
def numbers(began, room, files=100, all=10**6): m["write_json"](m["server_dir"]() + "/room.json", {"room": all, "reserve": 0, "buddies":
    {"anna": {"began": began, "room": room, "files": files}, "ben": {"began": began, "room": 10**6, "files": 100}}})
r, out, now = m["Room"](), [], time.monotonic
def put(who, path, size, status=200):
    if not r.enter(path, who, size): return "no"
    r.leave(path, path, status); return "yes"
numbers(now(), 20000)
out.append([put("anna", "/1", 4096), put("anna", "/2", 8000), put("anna", "/3", 8000)])        # 5120 + 9216 of 20000
out.append([put("anna", "/4", 4000, 507), put("anna", "/4", 4000)])                           # refused behind the door: takes nothing
numbers(now(), 6000)                                                                           # looked at
out.append([put("anna", "/5", 4000), put("anna", "/6", 4000), put("nobody", "/7", 1)])
numbers(0, 6000)
out.append([put("anna", "/8", 4000)])                                                          # the look began before /5 came
numbers(now(), 10**6, 1)
out.append([put("anna", "/9", 1), put("anna", "/10", 1)])                                      # one more file
numbers(now(), 10**6, 100, 12000)
out.append([put("anna", "/11", 1), put("anna", "/12", 1), put("ben", "/13", 1)])               # the space of all
g["os"].statvfs = lambda p: type("D", (), {"f_bavail": 1, "f_frsize": 100})
numbers(now(), 10**6)
out.append([put("ben", "/14", 1)])                                                             # the disk
print(json.dumps(out))`));
    assert.deepEqual(out, [['yes', 'yes', 'no'], ['yes', 'yes'], ['yes', 'no', 'no'], ['no'], ['yes', 'no'], ['yes', 'yes', 'no'], ['no']]);
}));

test('the end of a pairing is noticed by the timer, and what is a day old goes', { skip }, () => hosts(async (k, s) => {
    const [a] = two(k, s);
    const locks = k.at('place/hangar-buddy/serve/anna/repo/locks/');
    for (const n of ['old', 'new']) fs.writeFileSync(locks + sha(n), 'x');
    fs.utimesSync(locks + sha('old'), Date.now() / 1000 - 1.1 * DAY, Date.now() / 1000 - 1.1 * DAY);
    s.buddy(['leave', a.repo.id]);
    k.buddy(['watch']);
    assert.deepEqual(codes(k, 'Anna'), ['ended']);
    assert.deepEqual(fs.readdirSync(locks), [sha('new')]);
}));

test('small files count with what they take, and there is an end to their number', { skip }, () => hosts(async (k, s) => {
    const [a, b] = two(k, s, { spaceBytes: 200 * MB });
    fs.writeFileSync(s.at('src/f'), crypto.randomBytes(MB));
    assert.equal(restic(s, a.repo, ['backup', s.at('src')]).status, 0);
    k.buddy(['watch']);
    const row = () => k.buddy(['status']).partners[0];
    const before = row().live;
    const c = client(a.repo);
    const flood = async (n, from, where) => (await Promise.all(small(n, from).map((x) => c.put(where, x)))).filter((x) => x === 200).length;
    assert.equal(await flood(600, 0, 'data/'), 600);
    k.buddy(['watch']);
    assert.ok(row().live - before >= 600 * 1024, '600 files count as ' + (row().live - before) + ' bytes');

    k.write('etc/buddy/_host.json', { ...k.json('etc/buddy/_host.json'), maxFiles: 900 });
    k.buddy(['arrived']);
    assert.deepEqual(codes(k, 'Anna'), []);
    const stored = await flood(400, 1000, 'data/');
    assert.ok(stored > 200 && stored < 300, stored + ' of 400 were stored');
    k.buddy(['watch']);
    assert.deepEqual(codes(k, 'Anna'), ['files']);
    const r = restic(s, a.repo, ['restore', 'latest', '--target', s.at('out')]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(restic(s, b.repo, ['backup', s.at('src')]).status, 0, 'the other one cannot back up');
    c.end();
}));

test('the owner hears of a disk that fills up before it is full, and one that is gone is no crash', { skip }, () => hosts(async (k, s) => {
    pair(k, s);
    const at = (free) => JSON.parse(k.python(`g = m["host_alerts"].__globals__
g["disk_room"] = lambda h: (${free}, 1000)
h = m["load_host"]()
print(json.dumps([[a["code"] for a in m["host_alerts"](h)], g["disk_spare"](h)]))`));
    assert.deepEqual([at(5000), at(1900), at(900)], [[[], 4000], [['disk-low'], 900], [['disk-full'], 0]]);
    fs.renameSync(k.at('place/hangar-buddy'), k.at('unplugged'));
    for (let i = 0; i < 2; i++) k.buddy(['watch']);
    assert.equal(k.python(`print(m["host_alerts"](m["load_host"]())[0]["code"])`).trim(), 'gone');
    fs.renameSync(k.at('unplugged'), k.at('place/hangar-buddy'));
}));

test('a copy that came while the clock was ahead does not hide that none has come since', { skip }, () => hosts(async (k, s) => {
    pair(k, s);
    const got = k.python(`import os
h, p, D, T = m["load_host"](), m["load_partner"]("anna"), ${DAY}, time.time()
def put(t):
    path = m["home_of"](h) + "/serve/anna/repo/snapshots/" + "%064x" % int(t)
    open(path, "w").close(); os.utime(path, (t, t))
def codes(t): return [a["code"] for a in m["alerts_for"](h, p, m["review"](h, p, t), t)]
put(T); put(T + 300 * D)
m["review"](h, p, T + 300 * D)
print(json.dumps([codes(T + d * D) for d in (1, 8, 60)]))`);
    assert.deepEqual(JSON.parse(got), [[], ['stale'], ['stale']]);
}));

test('a full place can still be thinned and restored from', { skip }, () => hosts(async (k, s) => {
    const { repo, id } = pair(k, s, { spaceBytes: 100 * MB });
    addRepo(s, repo);
    restic(s, repo, ['init']);
    for (const n of ['one', 'two', 'three']) {
        fs.writeFileSync(s.at('src/' + n), crypto.randomBytes(25 * MB));
        assert.equal(restic(s, repo, ['backup', s.at('src')]).status, 0);
    }
    fs.writeFileSync(s.at('src/four'), crypto.randomBytes(60 * MB));
    const full = require('node:child_process').spawnSync('timeout', ['-s', 'INT', '15', 'restic', '-r', 'rest:' + repo.url, '--password-file',
        s.at('etc/repos/' + repo.id + '.key'), '--cache-dir', s.at('cache'), 'backup', s.at('src')], { env: { ...s.env,
        RESTIC_REST_USERNAME: repo.restUser, RESTIC_REST_PASSWORD: repo.restPassword, RESTIC_CACERT: repo.caCertFile } });
    assert.notEqual(full.status, 0, 'more was stored than there is space');
    k.buddy(['watch']);
    fs.rmSync(s.at('src/four'));
    const r = restic(s, repo, ['restore', 'latest', '--target', s.at('out')]);
    assert.equal(r.status, 0, r.stderr);
    restic(s, repo, ['unlock', '--remove-all']);
    const f = restic(s, repo, ['forget', '--keep-last', '1', '--group-by', 'host']);
    assert.equal(f.status, 0, f.stderr);
    k.buddy(['arrived']);
    assert.deepEqual([snapshots(s, repo).length, codes(k, 'Anna')], [1, []]);
    assert.equal(k.buddy(['status']).partners.find((p) => p.id === id).goneSnapshots, 2);
}));

test('a file that goes away while it is counted is no fault', { skip }, () => hosts(async (k) => {
    fs.mkdirSync(k.at('box'));
    for (const n of ['a', 'b']) fs.writeFileSync(k.at('box/' + sha(n)), n);
    const left = k.python(`import os, types
real = m["OBJECT_RE"]
def look(name):
    if name == "${sha('a')}": os.unlink("${k.at('box')}/" + name)        # between the list and the look
    return real.fullmatch(name)
m["sizes_in"].__globals__["OBJECT_RE"] = types.SimpleNamespace(fullmatch=look)
fd = os.open("${k.at('box')}", os.O_RDONLY)
print(" ".join(m["sizes_in"](fd)))`);
    assert.equal(left.trim(), sha('b'));
}));

test('a file that was removed and stored again takes its space once', { skip }, () => hosts(async (k, s) => {
    const { repo } = pair(k, s);
    addRepo(s, repo);
    restic(s, repo, ['init']);
    fs.writeFileSync(s.at('src/f'), crypto.randomBytes(3 * MB));
    restic(s, repo, ['backup', s.at('src')]);
    k.buddy(['watch']);
    const c = client(repo);
    const dir = k.at('place/hangar-buddy/serve/anna/repo/data');
    const files = fs.readdirSync(dir, { recursive: true }).filter((f) => f.length > 60);
    assert.ok(files.length > 0);
    for (const f of files) {
        const body = fs.readFileSync(path.join(dir, f));
        assert.equal(await c.ask('DELETE', 'data/' + path.basename(f)), 200);
        assert.equal(await c.put('data/', body), 200);
    }
    c.end();
    k.buddy(['watch']);
    for (const f of files) {
        const [live, held] = ['serve/anna/repo', 'held/anna'].map((d) => fs.statSync(k.at('place/hangar-buddy/' + d + '/data/' + f)));
        assert.equal(live.ino, held.ino, 'there are two of ' + f);
    }
    assert.equal(restic(s, repo, ['check', '--read-data']).status, 0);
}));

// Snapshots that arrive and go over months, with the clock of our choice. Only one of the
// folders for data, so that a look is quick. `policy` says which of them stay.
const months = (k, script) => JSON.parse(k.python(`import os, hashlib
g = m["review"].__globals__
g["BUCKETS"] = ["index", "keys", "snapshots", "data/00"]
h, p = m["load_host"](), m["load_partner"]("anna")
base = m["home_of"](h) + "/serve/anna/repo/"
T0 = time.time() + 1000 * ${DAY}
class Run:
    def __init__(self): self.have, self.n, self.alarm = {}, 0, None
    def add(self, t, size=100):
        self.n += 1
        name = hashlib.sha256(b"%d" % self.n).hexdigest()
        for d, c in (("snapshots/", b"s"), ("data/00/", b"d" * size)):
            with open(base + d + name, "wb") as fh: fh.write(c)
            os.utime(base + d + name, (T0 + t, T0 + t))
        self.have[name] = t
    def drop(self, names):
        for name in list(names):
            del self.have[name]
            for d in ("snapshots/", "data/00/"): os.unlink(base + d + name)
    def look(self, t):
        self.st = m["review"](h, p, T0 + t)
        if self.st.get("unusual") and self.alarm is None: self.alarm = t / ${DAY}
D, H = ${DAY}, 3600
r = Run()
${script}`));

test('a sender that removes its old snapshots little by little is noticed before the first is gone for good', { skip }, () => {
    // Never more than half of the older ones within a day. Half of them, then a day and a
    // half of rest, and so on; or a few at a time.
    // Also when all of them arrived on one day.
    const ways = ['D, every=6, most=64', 'D, every=4, most=5', 'D, every=1, most=1', '600, every=6, most=64'];
    return Promise.all(ways.map((way) => hosts(async (k, s) => {
        pair(k, s);
        const got = months(k, `
def attack(apart, every, most):
    for d in range(64): r.add(60 * D - (63 - d) * apart)
    r.look(64 * D)
    for i in range(1, 4 * 75):
        t = 64 * D + i * 6 * H
        if i % every == 0:
            old = sorted((n for n in r.have if t - r.have[n] > 2.1 * D), key=r.have.get)
            r.drop(old[:min(most, len(old) // 2)])
        if i % 8 == 0 and apart == D: r.add(t)       # and it goes on with backups, to look alive
        r.look(t)
attack(${way})
held = len(os.listdir(m["home_of"](h) + "/held/anna/snapshots"))
print(json.dumps({"alarm": r.alarm, "stored": r.n, "held": held}))`);
        assert.ok(got.alarm && got.alarm < 64 + 30, way + ': ' + JSON.stringify(got));
        assert.equal(got.held, got.stored, way + ': something is gone for good');
    })));
});

test('an ordinary retention raises no alarm, also after a holiday', { skip }, () => {
    const keep = (rules) => `
def keep(have, now):
    stay, names = set(), sorted(have, key=have.get, reverse=True)
    for size, count in ${rules}:
        if not count: stay |= {n for n in names if have[n] >= have[names[0]] - size}
        seen = []
        for n in names:
            key = int(have[n] // size) if size else n
            if count and key not in seen:
                seen.append(key)
                if len(seen) > count: break
                stay.add(n)
    return stay`;
    const policies = { 'last 1': '((0, 1),)', 'last 7': '((0, 7),)', 'last 30': '((0, 30),)', 'last 48, hourly': '((0, 48),)', 'last 30, hourly': '((0, 30),)',
        'daily 7, weekly 4, monthly 6': '((D, 7), (7 * D, 4), (30 * D, 6))', 'hourly 24, daily 7, weekly 5': '((H, 24), (D, 7), (7 * D, 5))',
        'daily 14': '((D, 14),)', 'the last 30 days': '((30 * D, 0),)', 'the last 7 days, then thin, hourly': '((7 * D, 0), (D, 30), (30 * D, 12))' };
    return Promise.all(Object.entries(policies).map(([name, rules]) => hosts(async (k, s) => {
        pair(k, s);
        const got = months(k, keep(rules) + `
often = 3 * H if "hourly" in "${name}" else D
t, end = 0, 118 * D
while t < end:
    away = 40 * D <= t < 54 * D or 70 * D <= t < 105 * D or 109 * D <= t < 112 * D
    if not away:
        r.add(t)
        r.drop(set(r.have) - keep(r.have, t))
    r.look(t)
    last = t
    t += often
print(json.dumps({"alarm": r.alarm, "reason": (r.st.get("unusual") or {}).get("reason"), "gone": r.st["goneSnapshots"], "first": (r.st["goneFor"] or 0) - T0 - last, "left": len(r.have)}))`);
        assert.equal(got.alarm, null, name + ': ' + JSON.stringify(got));
        assert.ok(got.gone > 0 && got.first > 0 && got.first <= 30 * DAY, name + ': ' + JSON.stringify(got));
    })));
});

test('a break explains only as much as it was long, and only once', { skip }, () => hosts(async (k, s) => {
    pair(k, s);
    const got = (script) => months(k, `
for d in range(64): r.add(d * D)
r.look(64 * D)
r.add(70 * D)
old = sorted(r.have, key=r.have.get)
${script}
print(json.dumps(r.alarm))`);
    const reset = `import shutil
for d in ("serve/anna/repo/", "held/anna/"):
    for b in ("snapshots/", "data/00/"):
        path = m["home_of"](h) + "/" + d + b
        for n in os.listdir(path): os.unlink(path + n)
os.unlink(m["state_path"]("anna"))
`;
    assert.equal(got('r.drop(old[:8]); r.look(70 * D + 60)'), null);
    assert.notEqual(got(reset + `r = Run()
for d in range(64): r.add(d * D)
r.look(64 * D)
r.add(70 * D)
old = sorted(r.have, key=r.have.get)
for i in range(8): r.drop(old[8 * i:8 * i + 8]); r.look(70 * D + 60 * i)`), null);
}));

test('nobody without a password keeps a buddy out, or takes a connection from one', { skip }, () => hosts(async (k, s) => {
    const { repo } = pair(k, s);
    addRepo(s, repo);
    const open = (address, n) => Promise.all(Array.from({ length: n }, () => new Promise((resolve) => {
        const c = net.connect({ port: k.port, host: '127.0.0.1', localAddress: address });
        c.on('error', () => {}); c.on('close', () => { c.gone = true; }); c.on('connect', () => resolve(c));
    })));
    const wait = () => new Promise((r) => setTimeout(r, 1200));
    const inside = client(repo);
    assert.equal(await inside.ask('GET', 'locks/'), 200);
    // From the address of the buddy too: everyone behind one router has the same.
    const all = [...await open('127.0.0.2', 100), ...await open('127.0.0.1', 100)];
    await wait();
    assert.equal(all.filter((c) => !c.gone).length, 32);
    assert.equal(s.buddy(['peer', repo.id]).reachable, true);
    for (let i = 3; i < 60; i++) all.push(...await open('127.0.0.' + i, 16));
    await wait();
    const left = all.filter((c) => !c.gone).length;
    assert.ok(left > 100 && left <= 128, left + ' strangers are connected');
    assert.equal(s.buddy(['peer', repo.id]).reachable, true);
    assert.equal(await inside.ask('GET', 'locks/'), 200);
    assert.equal(restic(s, repo, ['init']).status, 0);
    all.forEach((c) => c.destroy()); inside.end();
}));

test('the door lets nothing through but what restic asks for', { skip }, () => hosts(async (k, s) => {
    const { repo } = pair(k, s);
    addRepo(s, repo);
    restic(s, repo, ['init']);
    const port = k.port, login = (p = repo.restPassword) => 'Authorization: Basic ' + Buffer.from(repo.restUser + ':' + p).toString('base64') + '\r\n';
    const ask = (line, more = login(), body = '') => new Promise((resolve) => {
        let out = '';
        const c = tls.connect({ port, host: '127.0.0.1', rejectUnauthorized: false }, () => c.write(line + ' HTTP/1.1\r\nHost: x\r\n' + more + '\r\n' + body));
        const end = () => { clearTimeout(t); c.destroy(); resolve(out ? Number(out.slice(9, 12)) : 0); };
        const t = setTimeout(end, 3000);
        c.on('data', (d) => { out += d; end(); }); c.on('close', end); c.on('error', end);
    });
    const name = sha('x');
    for (const [line, more, want, body] of [['GET /anna/repo/config', undefined, 200], ['GET /anna/repo/config', '', 401], ['GET /anna/repo/config', login('x'), 401],
        ['GET /anna/repo/config', login() + 'X: ' + 'y'.repeat(20000) + '\r\n', 0], ['GET /' + 'y'.repeat(20000), undefined, 0],
        ['GET /anna/repo/../repo/config', undefined, 403], ['GET /anna/repo/%2e%2e/info/config', undefined, 403],
        ['GET /anna/repo/data/' + name.toUpperCase(), undefined, 403], ['GET /anna/info/keys/', undefined, 403], ['GET /anna/info/config', undefined, 200],
        ['DELETE /anna/info/config', undefined, 403], ['DELETE /anna/repo/config', undefined, 403], ['DELETE /anna/repo/data/', undefined, 403],
        ['POST /anna/info/config', login() + 'Content-Length: 1\r\n', 403, 'x'], ['PUT /anna/repo/config', undefined, 501],
        ['POST /anna/repo/data/' + name, login() + 'Transfer-Encoding: chunked\r\n', 403, '1\r\nx\r\n0\r\n\r\n'],
        ['POST /anna/repo/data/' + name, login() + 'Content-Length: 1\r\nTransfer-Encoding: chunked\r\n', 400, '1\r\nx\r\n0\r\n\r\n'],
        ['POST /anna/repo/data/' + name, login() + 'Content-Length: 1\r\nContent-Length: 2\r\n', 400, 'xy'],
        ['GET /pair/config', undefined, 401], ['GET /ben/repo/config', undefined, 401]])
        assert.equal(await ask(line, more, body), want, line.slice(0, 60) + ' ' + String(more).slice(-50));
}));

test('a folder that others may write to is refused', { skip }, () => hosts(async (k) => {
    fs.mkdirSync(k.at('open/inside'), { recursive: true });
    fs.chmodSync(k.at('open'), 0o777);
    for (const place of ['open', 'open/inside']) {
        const r = k.raw(['set-up'], { addresses: ['127.0.0.1'], spaceBytes: 100 * MB, place: k.at(place) });
        assert.match(r.stderr, /Others may write to .*open/);
    }
    fs.chmodSync(k.at('open'), 0o1777);
    setUp(k, { place: k.at('open/inside') });
}));
