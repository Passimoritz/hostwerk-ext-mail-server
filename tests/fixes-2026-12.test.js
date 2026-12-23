'use strict';
/* Found in December 2026: vault entry of the wrong mailbox, ports of two setups at once, admin password in the job result,
 * a program file that vanished, DNS that does not answer, fallback while the new version is already running. */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { MailServerService, IMPL, patchSource } = require('../server/mailserver');

function setup({ runJob = () => ({ id: 'j' }) } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hw-mail-12-'));
  const S = { general: { language: 'en' } };
  const registry = new Map();
  class ManagedProcess { constructor(id) { this.id = id; this.state = 'stopped'; registry.set(id, this); } info() { return { state: this.state }; } isRunning() { return this.state === 'running'; } }
  const core = {
    proc: { ManagedProcess, registry },
    download: { cmpVersion: (a, b) => String(a).localeCompare(String(b)) },
    jobs: { runJob, registerResumer: () => {} }, sac: {},
    ports: { isPortFree: async () => { await new Promise((r) => setTimeout(r, 2)); return true; }, findFreePort: async (start, used) => { let p = start; while (used.includes(p)) p++; return p; }, waitForPort: async (p, { isAlive }) => { await new Promise((r) => setTimeout(r, 200)); if (!isAlive()) throw new Error('process ended'); } },
    platform: { IS_WIN: true, exe: (x) => `${x}.exe` }, secrets: { seal: (x) => `enc:${x}`, open: (x) => String(x).replace(/^enc:/, '') }, 'smtp-client': {},
  };
  const ctx = { settings: { get: () => S, save: () => {} }, paths: { data: dir, logs: dir, bin: dir, cache: dir } };
  return { ctx, svc: new MailServerService({ ctx, core: (n) => core[n] }) };
}
const PORTS = { smtp: { label: 'SMTP (receiving)', std: 25, alt: 2525 }, imap: { label: 'IMAP (STARTTLS)', std: 143, alt: 1143 } };

test('vault: the same name on two domains – the entry belongs to the chosen domain', async () => {
  const { ctx, svc } = setup();
  const saved = [];
  ctx.passwordVault = { save: async (x) => saved.push(x) };
  const { id } = svc.create({ engine: 'stalwart', name: 'A' });
  svc.domains = async () => [{ id: 'd1', name: 'a.test' }, { id: 'd2', name: 'b.test' }];
  svc.accounts = async () => [{ id: '1', email: 'info@a.test' }, { id: '2', email: 'info@b.test' }];
  const orig = IMPL.stalwart.addAccount;
  IMPL.stalwart.addAccount = async () => {};
  try { await svc.addAccount(id, { name: 'info', domainId: 'd2', password: 'long-enough', vault: true }); } finally { IMPL.stalwart.addAccount = orig; }
  assert.deepStrictEqual(saved.map((x) => x.username), ['info@b.test']);
});

test('two setups at the same time never get the same ports', async () => {
  const { svc } = setup();
  const a = svc.create({ engine: 'stalwart', name: 'A' }).id; const b = svc.create({ engine: 'james', name: 'B' }).id;
  const job = { log() {} };
  const [x, y] = await Promise.all([svc.allocPorts(a, PORTS, false, job), svc.allocPorts(b, PORTS, false, job)]);
  assert.strictEqual(new Set([...Object.values(x), ...Object.values(y)]).size, 4);
  assert.deepStrictEqual(await svc.allocPorts(a, PORTS, false, job), x, 'the same server may have its own ports again');
});

test('setup: the job result does not carry the admin password', async () => {
  let done;
  const { svc } = setup({ runJob: (title, fn) => { done = fn({ log() {}, progress() {} }); return { id: 'j' }; } });
  const { id } = svc.create({ engine: 'stalwart', name: 'A' });
  const inst = svc.get(id);
  inst.start = async () => {};
  const orig = IMPL.stalwart.setup;
  IMPL.stalwart.setup = async () => ({ ports: { http: 8095 }, admin: { user: 'admin', secret: 'enc:geheim-77' } });
  try { svc.setup(id, { domain: 'a.test' }); const r = await done; assert.strictEqual(r.admin, 'admin'); assert.ok(!JSON.stringify(r).includes('geheim-77')); } finally { IMPL.stalwart.setup = orig; }
});

test('a program file that cannot be started is an error, not a crash', async () => {
  const { svc } = setup();
  await assert.rejects(IMPL.stalwart.probeSetup(svc, path.join(os.tmpdir(), 'no-such-stalwart.exe')), /process ended/);
});

test('DNS check: "missing" and "no answer" are different', async () => {
  const { svc } = setup();
  const dns = require('dns').promises;
  const orig = { t: dns.resolveTxt, m: dns.resolveMx };
  svc.domains = async () => [{ id: 'd', name: 'a.test', records: [{ name: 'a.test', type: 'TXT', value: 'v=spf1 mx -all' }, { name: 'a.test', type: 'MX', value: '10 mail.a.test.' }] }];
  dns.resolveTxt = async () => { throw Object.assign(new Error('x'), { code: 'ENODATA' }); };
  dns.resolveMx = async () => { throw Object.assign(new Error('x'), { code: 'ETIMEOUT' }); };
  try {
    assert.deepStrictEqual((await svc.checkDns('x', 'd')).map((r) => r.ok), [false, null]);
    dns.resolveTxt = async () => [['v=spf1 mx ', '-all']];
    dns.resolveMx = async () => [{ priority: 10, exchange: 'mail.a.test' }];
    assert.deepStrictEqual((await svc.checkDns('x', 'd')).map((r) => r.ok), [true, true]);
  } finally { dns.resolveTxt = orig.t; dns.resolveMx = orig.m; }
});

test('update fallback: servers on the new version stop before its folder is deleted', async () => {
  const { ctx, svc } = setup();
  const root = path.join(ctx.paths.bin, 'stalwart');
  const put = (v) => { fs.mkdirSync(path.join(root, v), { recursive: true }); fs.writeFileSync(path.join(root, v, 'stalwart.exe'), ''); };
  put('0.13.4'); put('0.13.5');
  const order = [];
  for (const name of ['A', 'B']) {
    const i = svc.get(svc.create({ engine: 'stalwart', name }).id);
    i.cfg.configured = true; i.proc.state = 'running';
    i.stop = async () => { order.push(`stop ${name} ${fs.existsSync(path.join(root, '0.13.5'))}`); i.proc.state = 'stopped'; };
    i.start = async () => { if (name === 'B' && fs.existsSync(path.join(root, '0.13.5'))) throw new Error('B fails'); i.proc.state = 'running'; };
  }
  const orig = { p: IMPL.stalwart.probeSetup, d: IMPL.stalwart.download };
  IMPL.stalwart.probeSetup = async () => {};
  try {
    const p = patchSource(svc).plan({ latest: '0.13.5', target: {} });
    await assert.rejects(p.probe(), /B fails/);
    order.length = 0;
    await p.discard();
    assert.deepStrictEqual(order.slice(0, 2), ['stop A true', 'stop B true']);
    assert.ok(svc.configured().every((i) => i.proc.state === 'running'));
  } finally { IMPL.stalwart.probeSetup = orig.p; IMPL.stalwart.download = orig.d; }
});
