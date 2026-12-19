import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { tempDir } from './temp-dir.ts';

const transportUrl = new URL('../scripts/android-beta-live-transport.mjs', import.meta.url).href;
const ledgerUrl = new URL('../scripts/android-beta-live-ledger.mjs', import.meta.url).href;
const lockUrl = new URL('../scripts/android-beta-device-lock.mjs', import.meta.url).href;
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

async function until(predicate, timeout = 45000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { if (predicate()) return; await wait(25); }
  throw Error('The synthetic ownership operation timed out');
}

function pathExists(file) {
  try { lstatSync(file); return true; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

function fakeAdb(directory) {
  writeFileSync(path.join(directory, 'readlink'), '#!/bin/sh\nif test -f "$SONDER_FAKE_ADB_STATE/fail-readlink"; then exit 1; fi\nexec /usr/bin/readlink "$@"\n', { mode: 0o700 });
  writeFileSync(path.join(directory, 'adb'), `#!/usr/bin/env node
const fs=require('fs'), path=require('path'), {spawnSync}=require('child_process');
const state=process.env.SONDER_FAKE_ADB_STATE, app=path.join(state,'app');
const c=process.argv.slice(8), last=c.at(-1)||'', file=n=>path.join(state,n);
const read=n=>fs.existsSync(file(n))?fs.readFileSync(file(n),'utf8'):'';
const save=(n,v)=>fs.writeFileSync(file(n),v), remove=n=>{try{fs.unlinkSync(file(n));}catch(e){if(e.code!=='ENOENT')throw e;}};
if(c[0]==='reverse'&&c[1]==='--no-rebind'){save('mapping','41000 '+c[3].slice(4));console.log('41000');}
else if(c[0]==='reverse'&&c[1]==='--list'){const x=read('mapping').trim().split(' ');if(x.length===2)console.log('emulator-5554 tcp:'+x[0]+' tcp:'+x[1]);}
else if(c[0]==='reverse'&&c[1]==='--remove')remove('mapping');
else if(c.includes('sh')&&last.includes('pidof'))console.log('inactive');
else if(c.includes('sh')&&last.includes('sonder-beta-live-profile-')){if(last.includes('rm -rf'))remove('profile');}
else if(c.includes('sh')&&c.includes('-c')){
  if(last.includes('SONDER_REMOVE_CONFIG')&&read('race')){
    const link=path.join(app,'files/sonder-beta-live.json'), staged=path.join(app,'files',fs.readlinkSync(link));
    if(read('race')==='content')fs.writeFileSync(staged,'changed during cleanup');
    if(read('race')==='link'){fs.unlinkSync(link);fs.symlinkSync('foreign-target',link);}
    remove('race');
  }
  if(last.includes('SONDER_REMOVE_TEMP')&&read('race')==='orphan-content'){
    const files=path.join(app,'files'), staged=fs.readdirSync(files).filter(n=>/^\\.sonder-beta-live-[a-f0-9]{16}$/.test(n));
    if(staged.length!==1)process.exit(1);
    fs.writeFileSync(path.join(files,staged[0]),'changed during cleanup');remove('race');
  }
  const command=last.startsWith("'")&&last.endsWith("'")?last.slice(1,-1):last;
  const result=spawnSync('sh',['-c',command],{cwd:app,input:fs.readFileSync(0),encoding:'utf8'});
  process.stdout.write(result.stdout||'');process.stderr.write(result.stderr||'');process.exitCode=result.status===null?1:result.status;
}
else if(c.includes('rm')&&last==='files/sonder-beta-live.json')fs.rmSync(path.join(app,last));
else if(c.includes('am')&&c.includes('start'))save('profile','synthetic');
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
  } catch { process.stdout.write('error\\n');process.exitCode=1; }
`;

function fixture(t) {
  const base=tempDir('sonder-live-ownership-');
  const scratch=path.join(base,'scratch'), locks=path.join(base,'locks'), state=path.join(base,'device'), bin=path.join(base,'bin');
  for (const dir of [scratch,locks,state,bin]) mkdirSync(dir,{mode:0o700});
  mkdirSync(path.join(state,'app')); mkdirSync(path.join(state,'app','files'));
  fakeAdb(bin);
  const env={...process.env,PATH:bin+path.delimiter+process.env.PATH,SONDER_FAKE_ADB_STATE:state};
  const children=[];
  t.after(()=>{for(const child of children)if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');});
  const start=tag=>{
    const child=spawn(process.execPath,['--input-type=module','-e',program,scratch,locks,tag],{env,stdio:['pipe','pipe','ignore']});
    child.output='';child.stdout.on('data',chunk=>{child.output+=chunk.toString();});
    child.completed=new Promise(resolve=>child.once('close',(code,signal)=>{child.outcome={code,signal};resolve(child.outcome);}));
    children.push(child);return child;
  };
  const line=async child=>{await until(()=>child.output.includes('\n')||child.exitCode!==null||child.signalCode!==null);return child.output.split('\n')[0];};
  const link=path.join(state,'app','files','sonder-beta-live.json');
  const staged=()=>path.join(path.dirname(link),readlinkSync(link));
  const ledgers=()=>readdirSync(scratch,{recursive:true}).filter(name=>/(?:^|\/)session\.json$/.test(name));
  const finish=async child=>{await until(()=>child.outcome);return await child.completed;};
  const stop=async child=>{child.stdin.end('stop');return await finish(child);};
  return {scratch,state,start,line,link,staged,ledgers,stop,finish};
}

for (const bad of ['changed','empty']) for (const mode of ['stop','recovery']) {
  test(`${mode} preserves ${bad} staged session content and its ledger`,async t=>{
    const f=fixture(t),first=f.start('first');assert.equal(await f.line(first),'ready');
    const stage=f.staged(), target=readlinkSync(f.link), data=bad==='empty'?'':'foreign fixture';
    writeFileSync(stage,data);
    let result;
    if(mode==='stop') result=await f.stop(first);
    else {
      first.kill('SIGKILL');await f.finish(first);
      const replacement=f.start('replacement');assert.equal(await f.line(replacement),'error');result=await f.finish(replacement);
    }
    assert.deepEqual(result,{code:1,signal:null});
    assert.equal(lstatSync(f.link).isSymbolicLink(),true);
    assert.equal(readlinkSync(f.link),target);
    assert.equal(readFileSync(stage,'utf8'),data);
    assert.ok(f.ledgers().length>0,'the ownership ledger must remain');
    assert.equal(existsSync(path.join(f.state,'mapping')),true);
    assert.equal(existsSync(path.join(f.state,'profile')),true);
  });
}

for (const bad of ['dangling','unreadable','unreadable-link','changed-without-link','empty-without-link']) for (const mode of ['stop','recovery']) {
  test(`${mode} retains evidence for ${bad} staged session state`,async t=>{
    const f=fixture(t),first=f.start('first');assert.equal(await f.line(first),'ready');
    const stage=f.staged(), target=readlinkSync(f.link), original=readFileSync(stage,'utf8');
    if(bad==='dangling')unlinkSync(stage);
    if(bad==='unreadable')chmodSync(stage,0);
    if(bad==='unreadable-link')writeFileSync(path.join(f.state,'fail-readlink'),'fixture');
    if(bad.endsWith('-without-link')) { unlinkSync(f.link);writeFileSync(stage,bad.startsWith('empty')?'':'foreign fixture'); }
    let result;
    if(mode==='stop')result=await f.stop(first);
    else {first.kill('SIGKILL');await f.finish(first);const replacement=f.start('replacement');assert.equal(await f.line(replacement),'error');result=await f.finish(replacement);}
    assert.deepEqual(result,{code:1,signal:null});
    if(bad.endsWith('-without-link'))assert.equal(pathExists(f.link),false);
    else {assert.equal(lstatSync(f.link).isSymbolicLink(),true);assert.equal(readlinkSync(f.link),target);}
    if(bad==='dangling')assert.equal(existsSync(stage),false);
    else if(bad==='unreadable') {
      assert.equal(lstatSync(stage).mode&0o777,0);
      chmodSync(stage,0o600);assert.equal(readFileSync(stage,'utf8')===original,true);
    } else if(bad==='unreadable-link')assert.equal(readFileSync(stage,'utf8')===original,true);
    else assert.equal(readFileSync(stage,'utf8'),bad.startsWith('empty')?'':'foreign fixture');
    assert.ok(f.ledgers().length>0,'the ownership ledger must remain');
    assert.equal(existsSync(path.join(f.state,'mapping')),true);
    assert.equal(existsSync(path.join(f.state,'profile')),true);
  });
}

for (const bad of ['content','link']) for (const mode of ['stop','recovery']) {
  test(`${mode} rechecks ${bad} ownership immediately before deleting`,async t=>{
    const f=fixture(t),first=f.start('first');assert.equal(await f.line(first),'ready');
    const stage=f.staged(), original=readFileSync(stage,'utf8');
    writeFileSync(path.join(f.state,'race'),bad);
    let result;
    if(mode==='stop')result=await f.stop(first);
    else {first.kill('SIGKILL');await f.finish(first);const replacement=f.start('replacement');assert.equal(await f.line(replacement),'error');result=await f.finish(replacement);}
    assert.deepEqual(result,{code:1,signal:null});
    assert.equal(lstatSync(f.link).isSymbolicLink(),true);
    if(bad==='content')assert.equal(readFileSync(stage,'utf8'),'changed during cleanup');
    else {assert.equal(readlinkSync(f.link),'foreign-target');assert.equal(readFileSync(stage,'utf8')===original,true);}
    assert.ok(f.ledgers().length>0,'the ownership ledger must remain');
    assert.equal(readdirSync(f.scratch,{recursive:true}).some(name=>/(?:^|\/)operation\.json$/.test(name)),true);
    assert.equal(existsSync(path.join(f.state,'mapping')),true);
    assert.equal(existsSync(path.join(f.state,'profile')),true);
  });
}

for (const mode of ['stop','recovery']) test(`${mode} rechecks an unlinked staged file before deleting`,async t=>{
  const f=fixture(t),first=f.start('first');assert.equal(await f.line(first),'ready');
  const stage=f.staged();unlinkSync(f.link);writeFileSync(path.join(f.state,'race'),'orphan-content');
  let result;
  if(mode==='stop')result=await f.stop(first);
  else {first.kill('SIGKILL');await f.finish(first);const replacement=f.start('replacement');assert.equal(await f.line(replacement),'error');result=await f.finish(replacement);}
  assert.deepEqual(result,{code:1,signal:null});
  assert.equal(pathExists(f.link),false);assert.equal(readFileSync(stage,'utf8'),'changed during cleanup');
  assert.ok(f.ledgers().length>0,'the ownership ledger must remain');
  assert.equal(readdirSync(f.scratch,{recursive:true}).some(name=>/(?:^|\/)operation\.json$/.test(name)),true);
  assert.equal(existsSync(path.join(f.state,'mapping')),true);
  assert.equal(existsSync(path.join(f.state,'profile')),true);
});

test('owned publication is removed on stop and after crash recovery, and restart works',async t=>{
  const f=fixture(t);
  let session=f.start('first');assert.equal(await f.line(session),'ready');
  let stage=f.staged();assert.deepEqual(await f.stop(session),{code:0,signal:null});
  assert.equal(pathExists(f.link),false);assert.equal(pathExists(stage),false);assert.deepEqual(f.ledgers(),[]);
  assert.equal(existsSync(path.join(f.state,'mapping')),false);assert.equal(existsSync(path.join(f.state,'profile')),false);
  assert.deepEqual(readdirSync(f.scratch,{recursive:true}).filter(name=>/(?:^|\/)(?:operation\.json|\.operation-[^/]+)$/.test(name)),[]);
  session=f.start('first');assert.equal(await f.line(session),'ready');stage=f.staged();
  session.kill('SIGKILL');await f.finish(session);
  const recovered=f.start('replacement');assert.equal(await f.line(recovered),'ready');
  assert.equal(pathExists(stage),false);
  const nextStage=f.staged();assert.deepEqual(await f.stop(recovered),{code:0,signal:null});
  assert.equal(pathExists(f.link),false);assert.equal(pathExists(nextStage),false);assert.deepEqual(f.ledgers(),[]);
  assert.equal(existsSync(path.join(f.state,'mapping')),false);assert.equal(existsSync(path.join(f.state,'profile')),false);
  assert.deepEqual(readdirSync(f.scratch,{recursive:true}).filter(name=>/(?:^|\/)(?:operation\.json|\.operation-[^/]+)$/.test(name)),[]);
});

test('confirmed absence of both publication paths can be cleaned and restarted',async t=>{
  const f=fixture(t),first=f.start('first');assert.equal(await f.line(first),'ready');
  const stage=f.staged();unlinkSync(f.link);unlinkSync(stage);
  assert.deepEqual(await f.stop(first),{code:0,signal:null});
  assert.deepEqual(f.ledgers(),[]);assert.equal(existsSync(path.join(f.state,'mapping')),false);
  const restart=f.start('restart');assert.equal(await f.line(restart),'ready');
  assert.deepEqual(await f.stop(restart),{code:0,signal:null});assert.deepEqual(f.ledgers(),[]);
});
