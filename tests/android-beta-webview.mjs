// Called only by android-beta-emulator.py against its disposable emulator WebView.
import { createRequire } from 'node:module';
import { join } from 'node:path';
const require = createRequire(join(process.env.BETA_CHECKOUT, 'package.json'));
const WebSocket = require('ws');
const port = Number(process.argv[2]);
const phase = process.argv[3];
if (!Number.isInteger(port) || !['stable-write', 'stable-read', 'beta-write', 'beta-read', 'beta-ui', 'beta-login'].includes(phase)) throw Error('Invalid test arguments');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

const expression = `(async () => {
  const phase = ${JSON.stringify(phase)};
  const bounded = (promise, label) => Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(Error(label + ' timed out')), 10000))]);
  for (let i = 0; i < 100 && (!window.Capacitor?.Plugins?.SonderAudio || !window.Capacitor?.Plugins?.Preferences); i++) {
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  const c = window.Capacitor;
  if (!c || !c.isNativePlatform() || !c.Plugins.App || !c.Plugins.Preferences || !c.Plugins.Filesystem || !c.Plugins.SonderAudio) throw Error('bridge unavailable');
  const app = await bounded(c.Plugins.App.getInfo(), 'native app information');
  const stable = phase.startsWith('stable');
  if (app.id !== (stable ? 'no.pecori.sonder' : 'no.pecori.sonder.beta') || location.origin !== 'https://localhost') throw Error('unexpected app identity');
  const tag = stable ? 'stable' : 'beta';
  const write = phase.endsWith('-write');
  const read = phase.endsWith('-read');
  const preferences = c.Plugins.Preferences;
  const files = c.Plugins.Filesystem;
  const indexed = async (save) => new Promise((resolve, reject) => {
    const open = indexedDB.open('sonder-beta-isolation-fixture', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('values');
    open.onerror = () => reject(Error('fixture database unavailable'));
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction('values', save ? 'readwrite' : 'readonly');
      const store = tx.objectStore('values');
      const op = save ? store.put(tag + '-web-database', 'saved') : store.get('saved');
      op.onerror = () => reject(Error('fixture database operation failed'));
      tx.oncomplete = () => { const result = save || op.result === tag + '-web-database'; db.close(); resolve(result); };
      tx.onerror = () => reject(Error('fixture database transaction failed'));
    };
  });
  if (write) {
    await bounded(preferences.set({key: tag + '-setting', value: tag + '-saved-setting'}), 'native setting write');
    if (stable) {
      localStorage.setItem('sonder-auth-token', 'synthetic-stable-session');
      localStorage.setItem('sonder-device-id', 'stable_fixture_identity_123456789');
      await bounded(preferences.set({key: 'sonder-auth-token', value: 'synthetic-stable-session'}), 'native auth write');
      await bounded(preferences.set({key: 'sonder-device-id', value: 'stable_fixture_identity_123456789'}), 'native identity write');
    }
    localStorage.setItem(tag + '-web-storage', tag + '-saved-web-storage');
    await bounded(indexed(true), 'web database write');
    await bounded(files.writeFile({path: tag + '-saved-file.txt', data: btoa(tag + '-saved-file'), directory:'DATA'}), 'native file write');
  }
  if (read) {
    const setting = await bounded(preferences.get({key: tag + '-setting'}), 'native setting read');
    const file = await bounded(files.readFile({path: tag + '-saved-file.txt', directory:'DATA'}), 'native file read');
    if (setting.value !== tag + '-saved-setting') throw Error('saved native setting changed');
    if (localStorage.getItem(tag + '-web-storage') !== tag + '-saved-web-storage') throw Error('saved web storage changed');
    if (!(await bounded(indexed(false), 'web database read'))) throw Error('saved web database changed');
    if (atob(file.data) !== tag + '-saved-file') throw Error('saved native file changed');
    if (stable) {
      const token = await preferences.get({key:'sonder-auth-token'});
      const identity = await preferences.get({key:'sonder-device-id'});
      const server = await preferences.get({key:'sonder-server-origin'});
      if (token.value !== 'synthetic-stable-session') throw Error('stable authentication changed');
      if (identity.value !== 'stable_fixture_identity_123456789') throw Error('stable identity changed');
      if (server.value !== 'https://127.0.0.1:9') throw Error('stable server setting changed');
    }
  }
  const playback = async (canary) => {
    const data = new Uint8Array(44 + 32000);
    const view = new DataView(data.buffer);
    const text = (i, s) => [...s].forEach((v, n) => view.setUint8(i + n, v.charCodeAt(0)));
    text(0, 'RIFF'); view.setUint32(4, data.length - 8, true); text(8, 'WAVE'); text(12, 'fmt ');
    view.setUint32(16,16,true); view.setUint16(20,1,true); view.setUint16(22,1,true);
    view.setUint32(24,8000,true); view.setUint32(28,16000,true); view.setUint16(32,2,true); view.setUint16(34,16,true);
    text(36,'data'); view.setUint32(40,data.length-44,true);
    let audio;
    try { audio = await files.writeFile({path:'synthetic-audio.wav',data:btoa(String.fromCharCode(...data)),directory:'DATA'}); }
    catch { throw Error('could not prepare synthetic audio'); }
    try {
      await c.Plugins.SonderAudio.load({url:audio.uri, mimeType:'audio/wav', headers:{Authorization:'Bearer ' + canary}, loadId:'synthetic-beta-audio'});
      await c.Plugins.SonderAudio.play();
    } catch { throw Error('could not start synthetic audio'); }
    let played = false;
    for (let i = 0; i < 20; i++) {
      await new Promise(resolve => setTimeout(resolve, 250));
      if ((await c.Plugins.SonderAudio.getStatus()).currentTime > 0) { played = true; break; }
    }
    await c.Plugins.SonderAudio.pause();
    if (!played) throw Error('synthetic audio did not play');
  };
  if (phase === 'beta-write') {
    await preferences.set({key:'synthetic-log-control', value:'synthetic-control-canary'});
    await playback('synthetic-control-canary');
  }
  if (phase === 'beta-ui' || phase === 'beta-login') {
    for (let i = 0; i < 100 && !document.querySelector('#signin-server'); i++) await new Promise(resolve => setTimeout(resolve, 100));
    const server = document.querySelector('#signin-server');
    const username = document.querySelector('#signin-username');
    const password = document.querySelector('#signin-password');
    const form = document.querySelector('.signin-form');
    const visible = server && username && password && form && server.getBoundingClientRect().width > 0 && document.body.innerText.includes('Sign in');
    if (!visible) throw Error('the sign-in UI did not render');
    if (phase === 'beta-ui') {
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      await new Promise(resolve => setTimeout(resolve, 500));
      return true;
    }
    let sawLogin = false;
    window.fetch = async (url, options = {}) => {
      const path = new URL(typeof url === 'string' ? url : url.url, location.href).pathname;
      if (path === '/api/auth/login') {
        const body = JSON.parse(options.body);
        if (body.password !== 'synthetic-login-canary' || body.token !== true) throw Error('unexpected login request');
        sawLogin = true;
        return new Response(JSON.stringify({ok:true,token:'synthetic-session-canary'}), {status:200});
      }
      if (path === '/api/auth/status') return new Response(JSON.stringify({required:true,authenticated:true,user:{id:7,username:'fixture',role:'user'}}), {status:200});
      return new Response('{}', {status:200});
    };
    const set = (input, value) => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,value); input.dispatchEvent(new Event('input',{bubbles:true})); };
    set(server,'https://fixture.invalid'); set(username,'fixture'); set(password,'synthetic-login-canary');
    await new Promise(resolve => setTimeout(resolve, 100));
    form.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}));
    let loggedIn = false;
    for (let i = 0; i < 100; i++) {
      const token = await preferences.get({key:'sonder-auth-token'});
      if (sawLogin && token.value === 'synthetic-session-canary') { loggedIn = true; break; }
      await new Promise(resolve => setTimeout(resolve,100));
    }
    if (!loggedIn) throw Error('synthetic login did not complete');
    await playback('synthetic-playback-canary');
  }
  return true;
})()`;

async function evaluate(url) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    const timer = setTimeout(() => { socket.terminate(); reject(Error('WebView debugger timed out')); }, 45000);
    socket.on('open', () => socket.send(JSON.stringify({id:1, method:'Runtime.evaluate', params:{expression,awaitPromise:true,returnByValue:true}})));
    socket.on('message', data => {
      const result = JSON.parse(data.toString());
      if (result.id !== 1) return;
      clearTimeout(timer); socket.close();
      if (result.error || result.result?.exceptionDetails || result.result?.result?.value !== true) {
        const description = result.result?.exceptionDetails?.exception?.description ?? result.error?.message ?? result.result?.exceptionDetails?.text ?? '';
        const known = ['bridge unavailable', 'unexpected app identity', 'fixture database unavailable', 'fixture database operation failed',
          'fixture database transaction failed', 'saved native setting changed', 'saved web storage changed', 'saved web database changed', 'saved native file changed', 'stable authentication changed', 'stable identity changed', 'stable server setting changed', 'synthetic audio did not play',
          'could not prepare synthetic audio', 'could not start synthetic audio',
          'the sign-in UI did not render', 'unexpected login request', 'synthetic login did not complete'];
        const safe = description.split('\n')[0].replace(/synthetic[-a-z0-9_]+/gi, '[fixture]').replace(/(?:https?:\/\/|file:\/\/)\S+/g, '[path]').slice(0, 180);
        reject(Error(known.find(message => description.includes(message)) ?? (safe || 'WebView fixture check failed')));
      } else resolve();
    });
    socket.on('error', () => { clearTimeout(timer); reject(Error('WebView debugger unavailable')); });
  });
}
for (let attempt = 0; attempt < 30; attempt++) {
  try {
    const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
    const page = targets.find(item => typeof item.url === 'string' && item.url.startsWith('https://localhost'));
    if (page) { await evaluate(page.webSocketDebuggerUrl); console.log(`${phase} passed`); process.exit(0); }
  } catch (error) {
    if (!['fetch failed', 'WebView debugger unavailable', 'WebView debugger timed out'].includes(error.message) && !error.message.includes('context was destroyed')) { console.error(error.message); process.exit(1); }
  }
  await delay(1000);
}
console.error('WebView did not become available');
process.exit(1);
