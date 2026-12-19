// Invoked against the explicitly selected disposable emulator's own WebView.
// All returned values are booleans; fixture credentials and app data stay private.
import { createRequire } from 'node:module';
import { join } from 'node:path';
const require = createRequire(join(process.env.BETA_CHECKOUT, 'package.json'));
const WebSocket = require('ws');
const port = Number(process.argv[2]);
const mode = process.argv[3];
const badPort = Number(process.argv[4] || 0);
if (!Number.isInteger(port) || port < 1024 || !['marker', 'set-bundled', 'check-bundled', 'check-live', 'sign-in', 'save-play', 'write-live', 'second-live'].includes(mode)) throw Error('Invalid fixture arguments');

const expression = `(async () => {
  let stage = 'initialization';
  try {
  const mode = ${JSON.stringify(mode)}, badPort = ${JSON.stringify(badPort)};
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const bounded = p => Promise.race([p, new Promise((_,reject)=>setTimeout(()=>reject(Error('timeout')),15000))]);
  const cap = window.Capacitor;
  if (!cap || !cap.nativePromise || !cap.isNativePlatform() || location.origin !== 'https://localhost') return {ready:false};
  const app = await bounded(cap.nativePromise('App','getInfo',{}));
  if (!app || app.id !== 'no.pecori.sonder.beta') return {ready:false};
  const prefs = cap.Plugins.Preferences;
  if (!prefs) return {ready:false};
  const marker = document.getElementById('sonder-live-fixture');
  const visible = !!marker && marker.getBoundingClientRect().width > 0 && marker.getBoundingClientRect().height > 0;
  const notice = !!document.getElementById('sonder-beta-live-notice') && document.body.innerText.includes('saved files and audio are isolated to this session');
  if (mode === 'marker') return {ready:true, visible, notice, marker:visible ? marker.textContent : ''};
  if (mode === 'set-bundled') {
    await bounded(prefs.set({key:'sonder-auth-token',value:'synthetic-bundled-credential'}));
    localStorage.setItem('sonder-auth-token','synthetic-bundled-credential');
    return {ok:true};
  }
  if (mode === 'check-bundled') {
    stage = 'bundled preferences';
    const token = await bounded(prefs.get({key:'sonder-auth-token'}));
    stage = 'bundled file read';
    const file = await bounded(cap.Plugins.Filesystem.readFile({path:'beta-saved-file.txt',directory:'DATA'}));
    stage = 'bundled audio file';
    const uri = await bounded(cap.Plugins.Filesystem.getUri({path:'synthetic-audio.wav',directory:'DATA'}));
    stage = 'bundled audio load';
    await bounded(cap.Plugins.SonderAudio.load({url:uri.uri,mimeType:'audio/wav',loadId:'synthetic-recovery'}));
    stage = 'bundled audio playback';
    await bounded(cap.Plugins.SonderAudio.play());
    let played = false;
    for (let i=0;i<24;i++) { await wait(250); if ((await bounded(cap.Plugins.SonderAudio.getStatus())).currentTime > 0) { played=true; break; } }
    await bounded(cap.Plugins.SonderAudio.pause());
    stage = 'bundled native HTTP';
    const response = await bounded(cap.nativePromise('CapacitorHttp','get',{url:'http://127.0.0.1:'+badPort+'/bundle'}));
    const root = document.getElementById('root'), rect = root && root.getBoundingClientRect();
    return {rendered:!!root && !!root.innerText.trim() && !!rect && rect.width > 0 && rect.height > 0 && !visible,
      credential:token.value==='synthetic-bundled-credential' && localStorage.getItem('sonder-auth-token')==='synthetic-bundled-credential',
      file:atob(file.data)==='beta-saved-file', audio:played, http:response.status===200};
  }
  const denied = async (plugin, method, options) => {
    try { await bounded(cap.nativePromise(plugin,method,options)); return false; }
    catch (error) { return error && error.code === 'SONDER_LIVE_DENIED'; }
  };
  stage = 'live isolation';
  if (mode === 'check-live' || mode === 'second-live') {
    const token = await prefs.get({key:'sonder-auth-token'});
    const setting = await prefs.get({key:'beta-setting'});
    const old = await prefs.get({key:'synthetic-live-only'});
    const dbNames = typeof indexedDB.databases === 'function' ? (await indexedDB.databases()).map(db=>db.name) : [];
    const isolated = token.value===null && setting.value===null && old.value===null &&
      !localStorage.getItem('sonder-auth-token') && !localStorage.getItem('beta-web-storage') &&
      !localStorage.getItem('synthetic-live-only') && !dbNames.includes('sonder-beta-isolation-fixture') &&
      !dbNames.includes('sonder-beta-live-fixture');
    if (mode === 'second-live') return {isolated, notice};
    const url = 'http://127.0.0.1:'+badPort+'/blocked';
    const http = await denied('CapacitorHttp','get',{url});
    const filesystem = await denied('Filesystem','downloadFile',{url,path:'fixture.bin',directory:'DATA'});
    const audio = await denied('SonderAudio','load',{url,mimeType:'audio/wav'});
    const read = await denied('Filesystem','readFile',{path:'/data/user/0/no.pecori.sonder.beta/files/beta-saved-file.txt',directory:'DATA'});
    await bounded(cap.Plugins.Filesystem.writeFile({path:'live-test.txt',directory:'DATA',data:btoa('session fixture')}));
    const saved = await bounded(cap.Plugins.Filesystem.readFile({path:'live-test.txt',directory:'DATA'}));
    const fileUri = await bounded(cap.Plugins.Filesystem.getUri({path:'live-test.txt',directory:'DATA'}));
    const local = await bounded(fetch(cap.convertFileSrc(fileUri.uri)));
    const ownFile = atob(saved.data)==='session fixture' && local.ok && (await local.text())==='session fixture';
    const paths = [
      '/_capacitor_file_/data/user/0/no.pecori.sonder.beta/files/beta-saved-file.txt',
      '/_capacitor_content_/fixture/secret',
      '/_capacitor_http_interceptor_?u='+encodeURIComponent(url),
    ];
    let handlers = true;
    for (const path of paths) { try { handlers = handlers && (await bounded(fetch(path))).status===403; } catch { handlers=false; } }
    let direct = false;
    try { await bounded(fetch(url)); } catch { direct=true; }
    let apiScope = false;
    try { await bounded(cap.nativePromise('SonderBetaApi','request',{method:'GET',path:'http://127.0.0.1:'+badPort+'/blocked'})); }
    catch { apiScope=true; }
    return {isolated, notice, http, filesystem, audio, read, ownFile, handlers, direct, apiScope};
  }
  stage = 'fixture sign-in';
  if (mode === 'sign-in') {
    for (let i=0;i<120 && !document.querySelector('#signin-server');i++) await wait(100);
    const server=document.querySelector('#signin-server'), username=document.querySelector('#signin-username');
    const password=document.querySelector('#signin-password'), form=document.querySelector('.signin-form');
    if (!(server && username && password && form && server.getBoundingClientRect().width>0)) return {rendered:false};
    const set=(element,value)=>{Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(element,value);element.dispatchEvent(new Event('input',{bubbles:true}));};
    set(server,'https://localhost');set(username,'fixture');set(password,'fixture-only');
    await wait(100);form.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}));
    let token = null;
    for(let i=0;i<120;i++){token=(await prefs.get({key:'sonder-auth-token'})).value;if(token)break;await wait(100);}
    if (!token) return {rendered:true,authenticated:false};
    const headers={authorization:'Bearer '+token,'x-sonder-user-id':'7'};
    const response=await bounded(fetch('/api/beta/check',{headers}));
    const result=await response.json();
    let redirectBlocked=false;
    try { await bounded(fetch('/api/beta/redirect?port='+badPort,{headers})); } catch { redirectBlocked=true; }
    return {rendered:true,authenticated:response.ok && result.userHeader==='7',redirectBlocked};
  }
  stage = 'fixture save and playback';
  if (mode === 'save-play') {
    const token=(await prefs.get({key:'sonder-auth-token'})).value;
    if(!token) return {authenticated:false};
    const headers={authorization:'Bearer '+token};
    await bounded(cap.Plugins.Filesystem.downloadFile({url:'https://localhost/api/media/fixture-track',path:'sonder-audio/fixture.audio',directory:'DATA',headers,recursive:true}));
    const saved=await bounded(cap.Plugins.Filesystem.stat({path:'sonder-audio/fixture.audio',directory:'DATA'}));
    const local=await bounded(cap.Plugins.Filesystem.getUri({path:'sonder-audio/fixture.audio',directory:'DATA'}));
    const play=async(url,extra)=>{
      await bounded(cap.nativePromise('SonderAudio','load',{url,mimeType:'audio/wav',loadId:'fixture-playback',...extra}));
      await bounded(cap.nativePromise('SonderAudio','play',{}));
      let playing=false;
      for(let i=0;i<30;i++){await wait(250);const status=await bounded(cap.nativePromise('SonderAudio','getStatus',{}));if(status.currentTime>0){playing=true;break;}}
      await bounded(cap.nativePromise('SonderAudio','pause',{}));return playing;
    };
    const filePlayback=await play(local.uri,{});
    const streamPlayback=await play('https://localhost/api/media/fixture-track',{headers});
    const proxy=await bounded(fetch('/_capacitor_http_interceptor_?u='+encodeURIComponent('https://localhost/api/media/fixture-track'),{headers}));
    const bytes=new Uint8Array(await proxy.arrayBuffer());
    return {saved:saved.size>44,filePlayback,streamPlayback,proxy:proxy.ok && String.fromCharCode(...bytes.slice(0,4))==='RIFF'};
  }
  stage = 'live storage';
  if (mode === 'write-live') {
    await prefs.set({key:'synthetic-live-only',value:'first-session'});
    localStorage.setItem('synthetic-live-only','first-session');
    await new Promise((resolve,reject)=>{const request=indexedDB.open('sonder-beta-live-fixture',1);request.onupgradeneeded=()=>request.result.createObjectStore('data');request.onsuccess=()=>{request.result.close();resolve();};request.onerror=reject;});
    return {ok:true};
  }
  } catch (_) { return {failed:true,stage}; }
})()`;

async function evaluate(url) {
  return await new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    const timer = setTimeout(() => { socket.terminate(); reject(Error('Fixture timed out')); }, 60000);
    socket.on('open', () => socket.send(JSON.stringify({id:1,method:'Runtime.evaluate',params:{expression,awaitPromise:true,returnByValue:true}})));
    socket.on('message', bytes => {
      const response = JSON.parse(bytes.toString()); if (response.id !== 1) return;
      clearTimeout(timer); socket.close();
      if (response.error || response.result?.exceptionDetails || !response.result?.result?.value) reject(Error('Fixture evaluation failed'));
      else resolve(response.result.result.value);
    });
    socket.on('error', () => { clearTimeout(timer); reject(Error('Fixture debugger unavailable')); });
  });
}
try {
  const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
  const page = targets.find(target => typeof target.url === 'string' && target.url.startsWith('https://localhost'));
  if (!page) throw Error('Fixture page unavailable');
  console.log(JSON.stringify(await evaluate(page.webSocketDebuggerUrl)));
} catch { console.error('Fixture WebView check failed'); process.exitCode = 1; }
