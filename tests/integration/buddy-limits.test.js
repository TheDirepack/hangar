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

