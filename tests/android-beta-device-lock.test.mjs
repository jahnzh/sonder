import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { tempDir } from './temp-dir.ts';
import { acquireBetaDeviceLock } from '../scripts/android-beta-device-lock.mjs';
import { abandonedLiveLedgers } from '../scripts/android-beta-live-ledger.mjs';

const moduleUrl = new URL('../scripts/android-beta-device-lock.mjs', import.meta.url).href;
const ledgerUrl = new URL('../scripts/android-beta-live-ledger.mjs', import.meta.url).href;
const transportUrl = new URL('../scripts/android-beta-live-transport.mjs', import.meta.url).href;
const identity = 'a'.repeat(64);
const selected = { transport: 'emulator-5554', identity, model: 'Synthetic emulator' };

async function childReady(code, args = []) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', code, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  for await (const chunk of child.stdout) {
    output += chunk;
    if (output.includes('ready\n')) return child;
  }
  throw Error('Synthetic lock holder did not start');
}

test('competing processes exclude the same device and do not block another device', async () => {
  const root = tempDir('sonder-beta-lock-');
  const mine = acquireBetaDeviceLock(root, identity);
  const other = acquireBetaDeviceLock(root, 'b'.repeat(64));
  const child = spawn(process.execPath, ['--input-type=module', '-e',
    `import { acquireBetaDeviceLock } from ${JSON.stringify(moduleUrl)}; try { acquireBetaDeviceLock(process.argv[1],process.argv[2]); process.exit(0); } catch { process.exit(23); }`, root, identity], { stdio: 'ignore' });
  assert.equal((await once(child, 'exit'))[0], 23);
  other.release(); mine.release();
  const next = acquireBetaDeviceLock(root, identity); next.release();
});

test('forced death while recovering releases the device lock and permits retry', async () => {
  const root = tempDir('sonder-beta-lock-');
  const scratch = tempDir('sonder-beta-recovery-');
  const oldDir = mkdtempSync(path.join(scratch, 'sonder-beta-live-env.'));
  const currentDir = mkdtempSync(path.join(scratch, 'sonder-beta-live-env.'));
  const make = spawn(process.execPath, ['--input-type=module', '-e',
    `import { createLiveLedger } from ${JSON.stringify(ledgerUrl)}; const selected=JSON.parse(process.argv[2]); createLiveLedger(process.argv[1],{selected,adbPort:15386,profileId:'c'.repeat(32)}).write({config:null,configAttempted:false,profileAttempted:false,reverseUncertain:false,launchUncertain:false,temporary:null,mappings:[]});`,
    oldDir, JSON.stringify(selected)], { stdio: 'ignore' });
  assert.equal((await once(make, 'exit'))[0], 0);
  // A directory left by the earlier implementation must not make the new
  // crash-released lock permanently unrecoverable.
  mkdirSync(path.join(oldDir, 'recovery.lock'), { mode: 0o700 });
  const holder = await childReady(`import { acquireBetaDeviceLock } from ${JSON.stringify(moduleUrl)}; import { abandonedLiveLedgers } from ${JSON.stringify(ledgerUrl)}; const lock=acquireBetaDeviceLock(process.argv[1],process.argv[3]); const selected=JSON.parse(process.argv[4]); if(abandonedLiveLedgers(process.argv[2],process.argv[5],selected,15386,lock).length!==1) process.exit(3); console.log('ready'); setInterval(()=>{},1000);`,
    [root, scratch, identity, JSON.stringify(selected), currentDir]);
  assert.throws(() => acquireBetaDeviceLock(root, identity), /active/);
  holder.kill('SIGKILL');
  await once(holder, 'exit');
  const lock = acquireBetaDeviceLock(root, identity);
  const stale = abandonedLiveLedgers(scratch, currentDir, selected, 15386, lock);
  assert.equal(stale.length, 1);
  stale[0].finish();
  lock.release();
});

test('competing full transports have one winner and the loser performs no device operations', async t => {
  const root = tempDir('sonder-beta-lock-');
  const log = path.join(root, 'operations');
  const program = `
    import { appendFileSync } from 'node:fs';
    import { once } from 'node:events';
    import { acquireBetaDeviceLock, assertBetaDeviceLock } from ${JSON.stringify(moduleUrl)};
    import { startLiveTransport } from ${JSON.stringify(transportUrl)};
    const [root,log,tag] = process.argv.slice(1);
    const selected={transport:'emulator-5554',identity:'a'.repeat(64),model:'Synthetic emulator'};
    const note = kind => appendFileSync(log,tag+':'+kind+'\\n');
    let config='', mapped=false;
    const recovery={acquire: s=>acquireBetaDeviceLock(root,s.identity),assert:(l,s)=>assertBetaDeviceLock(l,s.identity),
      abandoned:()=>[],create:()=>({write(){},finish(){}})};
    const options={selectionFile:'/synthetic',adbPort:15037,relayPort:30010,apiPort:30011,capability:'a'.repeat(64),profileId:'c'.repeat(32),
      recovery,configureAuthorities(){},verifyInstalled:async()=>note('verify')};
    const deps={select:()=>selected,verifyListeners:async()=>{},ready:()=>true,pause:async()=>{},adb(args,extra){
      note('device');const c=args.slice(2),last=c.at(-1);
      if(c[0]==='reverse'&&c[1]==='--no-rebind'){mapped=true;return '41000\\n';}
      if(c[0]==='reverse'&&c[1]==='--list') return mapped?'emulator-5554 tcp:41000 tcp:30010\\n':'';
      if(c[0]==='reverse'&&c[1]==='--remove'){mapped=false;return '';}
      if(c.includes('sh')&&last.includes('pidof'))return 'inactive\\n';
      if(c.includes('sh')&&last.includes('SONDER_CONFIG_STATE'))return config?'PRESENT\\n'+config:'ABSENT\\n';
      if(c.includes('sh')&&last.includes('SONDER_TEMP_STATE'))return config?'PRESENT\\n'+config:'ABSENT\\n';
      if(c.includes('sh')&&last.includes('SONDER_REMOVE_CONFIG')){if(config!==extra?.input)throw Error('fixture mismatch');config='';return '';}
      if(c.includes('sh')&&last.includes('SONDER_REMOVE_TEMP'))return '';
      if(c.includes('sh')&&extra?.input){config=extra.input;return '';}
      return '';
    }};
    try { const session=await startLiveTransport(options,deps);process.stdout.write('ready\\n');process.stdin.resume();await once(process.stdin,'end');await session.close(); }
    catch { process.stdout.write('blocked\\n'); }
  `;
  const winner = spawn(process.execPath, ['--input-type=module', '-e', program, root, log, 'winner'], { stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(() => { if (winner.exitCode === null) winner.kill('SIGKILL'); });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('Synthetic winning transport timed out')), 10000);
    winner.stdout.once('data', chunk => { clearTimeout(timer); chunk.toString().includes('ready') ? resolve() : reject(Error('Synthetic transport failed')); });
    winner.once('exit', () => { clearTimeout(timer); reject(Error('Synthetic transport exited early')); });
  });
  const loser = spawnSync(process.execPath, ['--input-type=module', '-e', program, root, log, 'loser'], { encoding: 'utf8', timeout: 10000 });
  assert.equal(loser.status, 0);
  assert.match(loser.stdout, /blocked/);
  assert.doesNotMatch(readFileSync(log, 'utf8'), /loser:/);
  winner.stdin.end();
  assert.equal((await once(winner, 'exit'))[0], 0);
});
