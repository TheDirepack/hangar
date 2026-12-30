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
const later = (k) => {      // the server may start again only some time after its last start
    const file = 'run/hangar-buddy-server/server.json';
    if (fs.existsSync(k.at(file))) k.write(file, { ...k.json(file), at: 0 });
};

test('everything a buddy can write counts, and no restart gives the same space again', { skip }, () => hosts(async (k, s) => {
    const [a, b] = two(k, s, { spaceBytes: 100 * MB });
    const c = client(a.repo), notes = client({ ...a.repo, url: a.repo.url.replace('/repo/', '/info/') });
    let stored = 0;
    for (let round = 0; round < 3; round++) {
        for (const where of ['locks/', 'keys/', 'data/'])
            for (let i = 0; i < 3; i++) {
                const body = crypto.randomBytes(10 * MB);
                if (await (where === 'keys/' ? notes : c).put(where, body) === 200) stored += body.length;
            }
        k.watch(); later(k); k.watch();
        k.systemctl('restart', 'hangar-buddy-server.service');
    }
    c.end(); notes.end();
    assert.ok(stored <= 101 * MB, 'one buddy stored ' + stored / MB + ' MB of 100');
    assert.ok(codes(k, 'Anna').includes('barred'), 'nobody is told');
    const p = k.buddy(['status']).partners;
    const left = fs.readdirSync(k.at('place/hangar-buddy/serve/anna/repo/locks')).length +
        fs.readdirSync(k.at('place/hangar-buddy/serve/anna/info/keys')).length;
    assert.equal(left, 0, 'what does not belong there is still there');
    // The other one goes on, and the first can be let in again.
    assert.deepEqual([a, b].map((x) => s.buddy(['peer', x.repo.id]).reachable), [false, true]);
    assert.deepEqual(p[1].alerts, []);
    k.buddy(['acknowledge', a.id]);
    assert.equal(s.buddy(['peer', a.repo.id]).reachable, true);
    assert.ok(!codes(k, 'Anna').includes('barred'));
}));

test('a lock and a message are no reason to shut anybody out', { skip }, () => hosts(async (k, s) => {
    const [a] = two(k, s);
    fs.writeFileSync(s.at('src/f'), 'x');
    for (let i = 0; i < 20; i++) fs.writeFileSync(k.at('place/hangar-buddy/serve/anna/repo/locks/' + sha('l' + i)), 'x'.repeat(300));
    s.buddy(['leave', a.repo.id]);
    k.watch();
    assert.deepEqual(codes(k, 'Anna'), ['ended']);
    assert.equal(fs.readdirSync(k.at('place/hangar-buddy/serve/anna/repo/locks')).length, 20);
}));

test('small files count with what they take, and there is an end to their number', { skip }, () => hosts(async (k, s) => {
    const [a, b] = two(k, s, { spaceBytes: 200 * MB });
    fs.writeFileSync(s.at('src/f'), crypto.randomBytes(MB));
    assert.equal(restic(s, a.repo, ['backup', s.at('src')]).status, 0);
    k.watch();
    const row = () => k.buddy(['status']).partners[0];
    const before = row().live;
    const c = client(a.repo);
    const flood = async (n, from, where) => (await Promise.all(small(n, from).map((x) => c.put(where, x)))).filter((x) => x === 200).length;
    assert.equal(await flood(600, 0, 'data/'), 600);
    k.watch();
    assert.ok(row().live - before >= 600 * 1024, '600 files count as ' + (row().live - before) + ' bytes');

    k.write('etc/buddy/_host.json', { ...k.json('etc/buddy/_host.json'), maxFiles: 900 });
    assert.deepEqual(codes(k, 'Anna'), []);
    const used = row().live;
    await flood(400, 1000, 'data/');
    k.watch();
    assert.deepEqual(codes(k, 'Anna'), ['crowded']);
    assert.ok(row().live > used, 'what they take is not counted any more');
    assert.equal(await flood(20, 2000, 'data/'), 0);
    const r = restic(s, a.repo, ['restore', 'latest', '--target', s.at('out')]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(restic(s, b.repo, ['backup', s.at('src')]).status, 0, 'the other one cannot back up');
    // The folder for locks stays open for a restore, and is no way around it.
    await flood(2100, 5000, 'locks/');
    k.watch();
    assert.deepEqual(codes(k, 'Anna').sort(), ['barred', 'crowded']);
    c.end();
}));

test('the owner hears of a disk that fills up before it is full, and its last part is not given away', { skip }, () => hosts(async (k, s) => {
    pair(k, s);
    const at = (free) => JSON.parse(k.python(`g = m["host_alerts"].__globals__
g["disk_room"] = lambda h: (${free}, 1000)
h = m["load_host"]()
print(json.dumps([[a["code"] for a in m["host_alerts"](h)], g["disk_spare"](h), m["may_change"](h, m["load_partner"]("anna"), {})]))`));
    assert.deepEqual([at(5000), at(1900), at(900), at(400)],
        [[[], 4000, true], [['disk-low'], 900, true], [['disk-full'], 0, true], [['disk-full'], 0, false]]);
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
    k.watch(); later(k); k.watch();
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
    k.watch();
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
    k.watch();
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
        seen = []
        for n in names:
            key = int(have[n] // size) if size else n
            if key not in seen:
                seen.append(key)
                if len(seen) > count: break
                stay.add(n)
    return stay`;
    const policies = { 'last 1': '((0, 1),)', 'last 7': '((0, 7),)', 'last 30': '((0, 30),)',
        'daily 7, weekly 4, monthly 6': '((D, 7), (7 * D, 4), (30 * D, 6))', 'hourly 24, daily 7, weekly 5': '((H, 24), (D, 7), (7 * D, 5))',
        'daily 14': '((D, 14),)' };
    return Promise.all(Object.entries(policies).map(([name, rules]) => hosts(async (k, s) => {
        pair(k, s);
        const got = months(k, keep(rules) + `
often = 3 * H if "hourly" in "${name}" else D
t, end = 0, 115 * D
while t < end:
    away = 60 * D <= t < 81 * D or 100 * D <= t < 104 * D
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

test('one address cannot take all places at the door', { skip }, () => hosts(async (k, s) => {
    const { repo } = pair(k, s);
    addRepo(s, repo);
    const open = (address, n) => Promise.all(Array.from({ length: n }, () => new Promise((resolve) => {
        const c = net.connect({ port: k.port, host: '127.0.0.1', localAddress: address });
        c.on('error', () => {}); c.on('close', () => { c.gone = true; }); c.on('connect', () => resolve(c));
    })));
    const wait = () => new Promise((r) => setTimeout(r, 1200));
    const all = await open('127.0.0.2', 100);
    await wait();
    assert.equal(all.filter((c) => !c.gone).length, 64);
    assert.equal(s.buddy(['peer', repo.id]).reachable, true);
    // As many addresses as it takes to fill it. Someone new still gets a place.
    for (let i = 3; i < 20; i++) all.push(...await open('127.0.0.' + i, 64));
    await wait();
    assert.ok(all.filter((c) => !c.gone).length > 1000);
    assert.equal(s.buddy(['peer', repo.id]).reachable, true);
    assert.equal(restic(s, repo, ['init']).status, 0);
    all.forEach((c) => c.destroy());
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
