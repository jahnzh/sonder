import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { tempDir } from './temp-dir.ts';

const transportUrl = new URL('../scripts/android-beta-live-transport.mjs', import.meta.url).href;
const ledgerUrl = new URL('../scripts/android-beta-live-ledger.mjs', import.meta.url).href;
const lockUrl = new URL('../scripts/android-beta-device-lock.mjs', import.meta.url).href;
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

async function until(test, timeout = 30000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { if (test()) return; await wait(20); }
  throw Error('Synthetic device operation timed out');
}

function fakeAdb(directory) {
  const file = path.join(directory, 'adb');
  writeFileSync(file, `#!/usr/bin/env node
const fs=require('fs'),path=require('path');
const state=process.env.SONDER_FAKE_ADB_STATE, c=process.argv.slice(2).slice(6), last=c.at(-1)||'';
const file=n=>path.join(state,n), has=n=>fs.existsSync(file(n)), read=n=>has(n)?fs.readFileSync(file(n),'utf8'):'';
const save=(n,v)=>fs.writeFileSync(file(n),v), remove=n=>{try{fs.unlinkSync(file(n));}catch(e){if(e.code!=='ENOENT')throw e;}};
function delay(kind){if(read('delay')!==kind)return;save('started',kind);Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,1500);}
if(c[0]==='reverse'&&c[1]==='--no-rebind'){save('mapping','41000 '+c[3].slice(4));console.log('41000');}
else if(c[0]==='reverse'&&c[1]==='--list'){const x=read('mapping').trim().split(' ');if(x.length===2)console.log('emulator-5554 tcp:'+x[0]+' tcp:'+x[1]);}
else if(c[0]==='reverse'&&c[1]==='--remove'){delay('reverse');remove('mapping');save('finished','reverse');}
else if(c.includes('sh')&&last.includes('pidof'))console.log('inactive');
else if(c.includes('sh')&&last.includes('SONDER_CONFIG_STATE'))process.stdout.write(has('config')?'PRESENT\\n'+read('config'):'ABSENT\\n');
else if(c.includes('sh')&&last.includes('SONDER_TEMP_STATE'))process.stdout.write(has('config')?'PRESENT\\n'+read('config'):'ABSENT\\n');
else if(c.includes('sh')&&last.includes('SONDER_REMOVE_CONFIG')){if(read('config')!==fs.readFileSync(0,'utf8'))process.exit(1);delay('config');remove('config');save('finished','config');}
else if(c.includes('sh')&&last.includes('SONDER_REMOVE_TEMP')){}
else if(c.includes('sh')&&last.includes('test ! -e files/sonder-beta-live.json')){if(has('config'))process.exit(1);}
else if(c.includes('sh')&&last.includes('cat > files/.sonder-beta-live-')){if(has('config'))process.exit(1);save('config',fs.readFileSync(0,'utf8'));}
else if(c.includes('am')&&c.includes('start'))save('profile','synthetic');
else if(c.includes('sh')&&last.includes('sonder-beta-live-profile-')&&last.includes('rm -rf'))remove('profile');
`, { mode: 0o700 });
}

const program = `
  import { mkdtempSync } from 'node:fs';
  import path from 'node:path';
  import { once } from 'node:events';
  import { startLiveTransport } from ${JSON.stringify(transportUrl)};
  import { createLiveLedger, abandonedLiveLedgers } from ${JSON.stringify(ledgerUrl)};
  import { acquireBetaDeviceLock, assertBetaDeviceLock } from ${JSON.stringify(lockUrl)};
  const [scratch,lockRoot,tag]=process.argv.slice(1);
  const dir=mkdtempSync(path.join(scratch,'sonder-beta-live-env.'));
  const selected={transport:'emulator-5554',identity:'a'.repeat(64),model:'Synthetic emulator'};
  const profileId=(tag==='first'?'c':'d').repeat(32);
  const recovery={
    acquire:s=>acquireBetaDeviceLock(lockRoot,s.identity),
    assert:(lock,s)=>assertBetaDeviceLock(lock,s.identity),
    abandoned:(s,lock)=>abandonedLiveLedgers(scratch,dir,s,15037,lock),
    create:(s,lock)=>{assertBetaDeviceLock(lock,s.identity);return createLiveLedger(dir,{selected:s,adbPort:15037,profileId});}
  };
  try {
    const session=await startLiveTransport({selectionFile:'/synthetic',adbPort:15037,relayPort:30010,apiPort:30011,
      capability:'a'.repeat(64),profileId,recovery,configureAuthorities(){},verifyInstalled:async()=>{}},
      {select:()=>selected,verifyListeners:async()=>{},ready:()=>true,pause:async()=>{}});
    process.stdout.write('ready\\n');process.stdin.resume();await once(process.stdin,'data');await session.close();
    process.stdout.write('closed\\n');
  } catch (error) {
    if (/Another private beta session is active/.test(error.message)) { process.stdout.write('blocked\\n'); process.exitCode=75; }
    else { process.stdout.write('error\\n'); process.exitCode=1; }
  }
`;

function observe(child) {
  child.output = '';
  child.stdout.on('data', chunk => { child.output += chunk.toString(); });
  child.on('error', error => { child.spawnError = error; });
  child.completed = new Promise(resolve => child.once('close', (code, signal) => {
    child.outcome = { code, signal };
    resolve(child.outcome);
  }));
  return child;
}

async function line(child) {
  await until(() => child.output.includes('\n') || child.exitCode !== null || child.signalCode !== null || child.spawnError);
  if (child.spawnError) throw child.spawnError;
  return child.output.split('\n')[0];
}

async function replacementAfterContention(start) {
  for (let attempt = 0; attempt < 40; attempt++) {
    const replacement = start('replacement');
    const response = await line(replacement);
    if (response === 'ready' && replacement.output === 'ready\n' && replacement.exitCode === null && replacement.signalCode === null) return replacement;
    if (response !== 'blocked') throw Error(`Unexpected child response: ${JSON.stringify(replacement.output)}`);
    await until(() => replacement.outcome || replacement.spawnError);
    const { code, signal } = await replacement.completed;
    if (replacement.spawnError) throw replacement.spawnError;
    if (code !== 75 || signal !== null || replacement.output !== 'blocked\n') {
      throw Error(`Unexpected child outcome: status=${code}, signal=${signal}, response=${JSON.stringify(replacement.output)}`);
    }
    await wait(50);
  }
  throw Error('Temporary session contention did not clear');
}

for (const [name, source] of [
  ['error', "process.stdout.write('error\\n'); process.exitCode = 1"],
  ['wrong status', "process.stdout.write('blocked\\n'); process.exitCode = 1"],
  ['malformed response', "process.stdout.write('unexpected\\n'); process.exitCode = 75"],
  ['signal', "process.kill(process.pid, 'SIGTERM')"],
]) test(`unexpected child ${name} is never retried even if another attempt could succeed`, async t => {
  let attempts = 0;
  const children = [];
  t.after(() => { for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  const start = () => {
    const code = ++attempts === 1
      ? source
      : "process.stdout.write('ready\\n'); process.stdin.resume()";
    const child = observe(spawn(process.execPath, ['-e', code], { stdio: ['pipe', 'pipe', 'ignore'] }));
    children.push(child);
    return child;
  };
  await assert.rejects(replacementAfterContention(start), /unexpected|error/i);
  assert.equal(attempts, 1);
});

test('only the explicit temporary contention response is retried', async t => {
  let attempts = 0;
  const children = [];
  t.after(() => { for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  const start = () => {
    const source = ++attempts === 1
      ? "process.stdout.write('blocked\\n'); process.exitCode = 75"
      : "process.stdout.write('ready\\n'); process.stdin.resume()";
    const child = observe(spawn(process.execPath, ['-e', source], { stdio: ['pipe', 'pipe', 'ignore'] }));
    children.push(child);
    return child;
  };
  await replacementAfterContention(start);
  assert.equal(attempts, 2);
});

test('a child spawn exception fails immediately without another attempt', async () => {
  let attempts = 0;
  await assert.rejects(replacementAfterContention(() => {
    attempts++;
    throw Error('synthetic spawn error');
  }), /synthetic spawn error/);
  assert.equal(attempts, 1);
});

test('an emitted child spawn error fails immediately without another attempt', async () => {
  let attempts = 0;
  await assert.rejects(replacementAfterContention(() => {
    attempts++;
    return observe(spawn('/nonexistent-sonder-beta-test-child', [], { stdio: ['pipe', 'pipe', 'ignore'] }));
  }), /ENOENT/);
  assert.equal(attempts, 1);
});

function fixture(t, delayed) {
  const base = tempDir('sonder-live-crash-');
  const scratch = path.join(base, 'scratch'), locks = path.join(base, 'locks'), state = path.join(base, 'device'), bin = path.join(base, 'bin');
  for (const dir of [scratch, locks, state, bin]) mkdirSync(dir, { mode: 0o700 });
  fakeAdb(bin); writeFileSync(path.join(state, 'delay'), delayed);
  const env = { ...process.env, PATH: bin + path.delimiter + process.env.PATH, SONDER_FAKE_ADB_STATE: state };
  const children = [];
  const start = tag => {
    const child = observe(spawn(process.execPath, ['--input-type=module', '-e', program, scratch, locks, tag], { env, stdio: ['pipe', 'pipe', 'ignore'] }));
    children.push(child); return child;
  };
  t.after(() => { for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  const closeCleanly = async child => {
    if (child.outcome || child.spawnError) throw Error('The session exited before its clean stop');
    child.stdin.end('stop');
    await until(() => child.outcome || child.spawnError);
    if (child.spawnError) throw child.spawnError;
    assert.deepEqual(await child.completed, { code: 0, signal: null });
    assert.match(child.output, /^ready\nclosed\n/);
    for (const name of ['config', 'mapping', 'profile']) assert.equal(existsSync(path.join(state, name)), false, `${name} remains`);
    const leftovers = readdirSync(scratch, { recursive: true }).filter(name => /(?:^|\/)(?:session\.json|operation\.json|\.operation-[^/]+)$/.test(name));
    assert.deepEqual(leftovers, []);
  };
  return { scratch, state, start, closeCleanly };
}

test('ordinary stop removes owned state and permits a clean restart', async t => {
  const { start, closeCleanly } = fixture(t, '');
  for (const tag of ['first', 'restart']) {
    const session = start(tag); assert.equal(await line(session), 'ready'); await closeCleanly(session);
  }
});

for (const delayed of ['config', 'reverse']) test(`parent death during delayed ${delayed} cleanup cannot affect a replacement session`, async t => {
  const { state, start, closeCleanly } = fixture(t, delayed);
  const first = start('first');
  assert.equal(await line(first), 'ready');
  first.stdin.write('stop');
  await until(() => existsSync(path.join(state, 'started')));
  first.kill('SIGKILL'); await once(first, 'exit');
  const competing = start('competing');
  assert.equal(await line(competing), 'blocked');
  await until(() => competing.outcome || competing.spawnError);
  if (competing.spawnError) throw competing.spawnError;
  assert.deepEqual(await competing.completed, { code: 75, signal: null });
  await until(() => existsSync(path.join(state, 'finished')));
  writeFileSync(path.join(state, 'delay'), '');
  const replacement = await replacementAfterContention(start);
  assert.ok(replacement && replacement.exitCode === null);
  const contents = readFileSync(path.join(state, 'config'), 'utf8');
  assert.equal(JSON.parse(contents).profileId, 'd'.repeat(32));
  await wait(1700);
  assert.equal(readFileSync(path.join(state, 'config'), 'utf8'), contents);
  assert.ok(existsSync(path.join(state, 'mapping')));
  await closeCleanly(replacement);
  const restarted = start('restart');
  assert.equal(await line(restarted), 'ready');
  await closeCleanly(restarted);
});
