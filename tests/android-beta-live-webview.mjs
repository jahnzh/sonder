// Invoked against the explicitly selected disposable emulator's own WebView.
// All returned values are booleans; fixture credentials and app data stay private.
import { createRequire } from 'node:module';
import { join } from 'node:path';
const require = createRequire(join(process.env.BETA_CHECKOUT, 'package.json'));
const WebSocket = require('ws');
const port = Number(process.argv[2]);
const mode = process.argv[3];
const badPort = Number(process.argv[4] || 0);
if (!Number.isInteger(port) || port < 1024 || !['marker', 'set-bundled', 'check-bundled', 'check-live', 'sign-in', 'media-fetch', 'ui-save-play', 'save-play', 'write-live', 'second-live', 'logout-start', 'logout-check'].includes(mode)) throw Error('Invalid fixture arguments');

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
    await bounded(cap.Plugins.SonderAudio.setMetadata({artworkUrl:url}));
    const read = await denied('Filesystem','readFile',{path:'/data/user/0/no.pecori.sonder.beta/files/beta-saved-file.txt',directory:'DATA'});
    const playlist='#EXTM3U\\n#EXT-X-VERSION:3\\n#EXT-X-TARGETDURATION:2\\n#EXTINF:2,\\n'+url+'\\n#EXT-X-ENDLIST\\n';
    await bounded(cap.Plugins.Filesystem.writeFile({path:'blocked-playlist.m3u8',directory:'DATA',data:playlist,encoding:'utf8'}));
    const playlistUri=await bounded(cap.Plugins.Filesystem.getUri({path:'blocked-playlist.m3u8',directory:'DATA'}));
    try {
      await bounded(cap.Plugins.SonderAudio.load({url:playlistUri.uri,mimeType:'application/x-mpegURL'}));
      await bounded(cap.Plugins.SonderAudio.play());await wait(2000);await bounded(cap.Plugins.SonderAudio.pause());
    } catch (_) { /* refusal is also safe */ }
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
    const books=await bounded(fetch('/api/books',{headers})), library=await bounded(fetch('/api/library',{headers}));
    const bookList=await books.json(), workList=await library.json();
    for(let i=0;i<150 && !document.querySelector('.library-shelf')?.innerText.includes('Synthetic Fixture Book');i++) await wait(100);
    const libraryRendered=!!document.querySelector('.library-shelf')?.innerText.includes('Synthetic Fixture Book');
    let redirectBlocked=false;
    try { redirectBlocked=!(await bounded(fetch('/api/beta/redirect?port='+badPort,{headers}))).ok; }
    catch { redirectBlocked=true; }
    return {rendered:true,authenticated:response.ok && result.userHeader==='7',redirectBlocked,
      books:books.ok && bookList[0]?.recordingId==='fixture-recording',
      library:library.ok && workList[0]?.workId==='fixture-work' && libraryRendered};
  }
  stage = 'ordinary fixture media fetch';
  if (mode === 'media-fetch') {
    const token=(await prefs.get({key:'sonder-auth-token'})).value;
    if(!token) return {authenticated:false};
    const headers={authorization:'Bearer '+token};
    const media='https://localhost/api/media/fixture-track?source=server';
    const whole=await bounded(fetch(media,{headers}));
    const bytes=new Uint8Array(await whole.arrayBuffer());
    const partial=await bounded(fetch(media,{headers:{...headers,range:'bytes=44-63'}}));
    const fragment=new Uint8Array(await partial.arrayBuffer());
    const bytesMatch=fragment.length===20 && fragment.every((value,index)=>value===bytes[44+index]);
    const fallback=await import('/src/device-fallback.ts');
    const fetcher=(url,init)=>fetch(url,{...init,headers:{...init?.headers,...headers}});
    const reachable=!(await fallback.isTransportFailure(media,fetcher,3000));
    const started=performance.now();
    const timedOut=await fallback.isTransportFailure(media+'&delay=1',fetcher,250);
    const canceledQuickly=timedOut && performance.now()-started<2500;
    let metrics={};
    for(let i=0;i<50;i++){
      const result=await bounded(fetch('/api/beta/metrics',{headers}));metrics=await result.json();
      if(metrics.aborted>=1)break;await wait(100);
    }
    const books=await (await bounded(fetch('/api/books',{headers}))).json();
    const sourcesModule=await import('/src/playback-sources.ts');
    const memory=fallback.failureMemory();memory.remember();
    const sources=await sourcesModule.getRecordingSources(books[0],()=>memory.clear());
    const location=await (await bounded(fetch('/api/media/fixture-track/location?source=server',{headers}))).json();
    let streamCleanup=true;
    const repeat=async(url,init)=>{const response=await fetcher(url,init);if(response.status!==206)streamCleanup=false;return response;};
    for(let i=0;i<66 && streamCleanup;i++){
      if(await fallback.isTransportFailure(media,repeat,3000)) streamCleanup=false;
      await wait(30);
    }
    return {bytes:whole.ok && bytes.length>100 && bytesMatch, range:partial.status===206 &&
      /^bytes 44-63\\//.test(partial.headers.get('content-range')||'') && partial.headers.get('content-type')==='audio/wav',
      reachable, canceled:canceledQuickly && metrics.aborted>=1, sources:sources.tracks[0]?.server===true &&
      !memory.recent() && location.source==='server',streamCleanup};
  }
  stage = 'fixture save and playback';
  if (mode === 'ui-save-play') {
    const tile=document.querySelector('[aria-label="About Synthetic Fixture Book"]');
    if(!tile) return {opened:false};
    tile.click();
    for(let i=0;i<150 && !document.querySelector('[role="switch"][aria-label="Keep on this device"]:not(:disabled)');i++) await wait(100);
    const toggle=document.querySelector('[role="switch"][aria-label="Keep on this device"]:not(:disabled)');
    if(!toggle) return {opened:true,saved:false};
    if(toggle.getAttribute('aria-checked')!=='true') toggle.click();
    const files=await import('/src/native-offline-backend.ts');
    const path=files.audioStoragePath('fixture-track');
    let saved=false;
    for(let i=0;i<200;i++){
      try { const info=await cap.Plugins.Filesystem.stat({path,directory:'DATA'});if(info.size>44){saved=true;break;} } catch (_) {}
      await wait(100);
    }
    const listen=[...document.querySelectorAll('.book-page-actions button')].find(button=>button.textContent.trim()==='Listen');
    if(!listen || listen.disabled) return {opened:true,saved,played:false};
    listen.click();
    let played=false;
    for(let i=0;i<80;i++){
      await wait(200);
      try { if((await cap.Plugins.SonderAudio.getStatus()).currentTime>0){played=true;break;} } catch (_) {}
    }
    await cap.Plugins.SonderAudio.pause();
    return {opened:true,saved,played};
  }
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
  stage = 'fixture sign-out';
  if (mode === 'logout-start') {
    const token=(await prefs.get({key:'sonder-auth-token'})).value;
    if(!token) return {clicked:false};
    sessionStorage.setItem('synthetic-old-token',token);
    location.hash='#settings/account';
    for(let i=0;i<120 && !document.querySelector('.settings-sign-out');i++) await wait(100);
    const button=document.querySelector('.settings-sign-out');
    if(!button) return {clicked:false};
    setTimeout(()=>button.click(),200);
    return {clicked:true};
  }
  if (mode === 'logout-check') {
    for(let i=0;i<120 && !document.querySelector('#signin-username');i++) await wait(100);
    const previous=sessionStorage.getItem('synthetic-old-token');
    if(!previous) return {signedOut:false};
    const response=await bounded(fetch('/api/books',{headers:{authorization:'Bearer '+previous}}));
    const token=(await prefs.get({key:'sonder-auth-token'})).value;
    const signedOut=!!document.querySelector('#signin-username') && token===null && response.status===401;
    if(signedOut) sessionStorage.removeItem('synthetic-old-token');
    return {signedOut};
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
