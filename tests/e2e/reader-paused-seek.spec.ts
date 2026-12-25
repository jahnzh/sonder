// @projects firefox, webkit-iphone-now-playing
// A paused seek moves the reader's highlight (#730, a regression from #593's seek fix). The player holds a load's
// seek target as the place until that seek is seen to land (src/seek-landing.ts). A seek made while the hold was
// still waiting (on the live check's TorBox stream the load's own seek was still being read) kept the reader on the
// held, older passage, or sought back to it. Every paused seek, backwards and forwards, to a mapped sentence in
// another passage must move the highlight there: on a stream whose load seek is still being read, on a stream
// whose load seek has landed, and on a device copy (#593's Firefox case).
import {test,expect,type Page} from "./device-store";
import {readFileSync} from "node:fs";
import {createServer} from "node:http";
import type {AddressInfo} from "node:net";
import {randomUUID} from "node:crypto";
import {readerFixture} from "../reader-fixture";
import {parseRange} from "../../server/range";
import {READER_WAIT_MS} from "./timing";
import {openRead,openListen,listenFace,showReadControls} from "./now-playing";
import {expectPlaysDeviceCopy} from "./device-copy";
import {textFrame} from "./reader-view";

test.use({viewport:{width:390,height:844}});
const imported:string[]=[];
const upstreams:(()=>void)[]=[];
test.afterEach(async({page})=>{
 await page.unrouteAll({behavior:"ignoreErrors"});
 for(const close of upstreams.splice(0))close();
 for(const id of imported.splice(0))await page.request.delete(`/api/library/${id}`);
});

const first=`<p>The first paragraph opens here. It carries a second sentence. A third sentence closes it.</p>`+
 `<p>The second paragraph begins now. Its middle sentence follows quickly. The last sentence ends the block.</p>`;
const second=`<p>Another chapter starts with this line. It goes on for a while. Then it stops.</p>`+
 `<p>A later paragraph comes next. It has its own sentences too. This one closes the chapter.</p>`;

type Interval={paragraphId:string;start:number;end:number;section:number};
/** An audiobook of one file with an EPUB of two chapters, narrated from 0 s and from 100 s. */
async function fixture(page:Page,name:string){
 const title=`${name} ${randomUUID().slice(0,8)}`;
 const response=await page.request.post("/api/import",{multipart:{title,author:"Seek QA",file:{name:"Narration.mp3",mimeType:"audio/mpeg",buffer:readFileSync("server/demo/alice-01.mp3")}}});
 expect(response.ok()).toBe(true);
 const id=(await response.json()).id;imported.push(id);
 const book=(await(await page.request.get("/api/books")).json()).find((b:any)=>b.id===id);
 const uploaded=await page.request.post(`/api/ebooks/import?workId=${book.workId}`,{multipart:{file:{name:"Seek.epub",mimeType:"application/epub+zip",buffer:await readerFixture({bodies:[first,second],title})}}});
 expect(uploaded.ok()).toBe(true);const ebook=(await uploaded.json()).id;
 const manifest=await(await page.request.get(`/api/reader/${ebook}`)).json();
 const created=await page.request.post("/api/alignments",{data:{ebookId:ebook,recordingId:book.recordingId,pairings:manifest.sections.map((section:any)=>({section:section.index,trackId:book.tracks[0].id,start:section.index*100,duration:95}))}});
 expect(created.ok()).toBe(true);
 await expect.poll(async()=>(await(await page.request.get(`/api/alignments?ebookId=${ebook}`)).json()).jobs[0]?.sectionsDone.length,{timeout:15000}).toBe(manifest.sections.length);
 const jobs=(await(await page.request.get(`/api/alignments?ebookId=${ebook}`)).json()).jobs;
 const map=await(await page.request.get(`/api/alignments/${jobs[0].id}/map`)).json();
 const intervals=(map.intervals as Interval[]).slice().sort((a,b)=>a.start-b.start);
 /** The middle of the first sentence of a passage other than `other`'s, in `section`, first or last of them. */
 const pick=(section:number,last:boolean,other?:Interval)=>{
  const candidates=intervals.filter(i=>i.section===section&&i.paragraphId!==other?.paragraphId&&i.end-i.start>1);
  const passage=(last?candidates[candidates.length-1]:candidates[0]).paragraphId;
  return candidates.find(i=>i.paragraphId===passage)!;
 };
 const saved=pick(1,true);
 return {book,title,intervals,saved,backwards:pick(0,false,saved),forwards:pick(1,false,saved)};
}
const middle=(interval:Interval)=>(interval.start+interval.end)/2;

async function instrument(page:Page){
 await page.addInitScript(()=>{
  const elements:HTMLAudioElement[]=[];(window as any).__audio=elements;
  const NativeAudio=window.Audio;
  window.Audio=class extends NativeAudio{constructor(src?:string){super(src);elements.push(this);}};
 });
}
// The page has no audio element with a source for a moment after it opens; taking one at once fails the test for nothing.
const audioThere=(page:Page)=>page.waitForFunction(()=>((window as any).__audio as HTMLAudioElement[]|undefined)?.some(a=>!!a.src));
const audio=async(page:Page)=>{await audioThere(page);return page.evaluate(()=>{const a=((window as any).__audio as HTMLAudioElement[]).find(a=>!!a.src)!;return {position:a.currentTime,paused:a.paused,src:a.src};});};
/** Seeks the element itself, as the live check does (scripts/verify-integrated-reader.mjs), and as a seek from outside the player would. */
const seekElement=async(page:Page,position:number)=>{await audioThere(page);await page.evaluate(position=>{((window as any).__audio as HTMLAudioElement[]).find(a=>!!a.src)!.currentTime=position;},position);};
const room=(page:Page)=>page.locator(".inline-reader");
async function savePlace(page:Page,book:any,position:number){
 const books=await(await page.request.get("/api/books")).json();
 const previous=books.find((b:any)=>b.recordingId===book.recordingId)?.progress?.updatedAt||0;
 const response=await page.request.post("/api/progress",{data:{recordingId:book.recordingId,trackId:book.tracks[0].id,position,duration:book.tracks[0].duration,updatedAt:Math.max(Date.now(),previous+1)}});
 expect(response.ok()).toBe(true);
}
/** Seeks the paused element to a sentence and waits for the reader to highlight its passage, keeping the pause. `sought` runs once the seek is made. */
async function seekTo(page:Page,interval:Interval,sought?:()=>void){
 const position=middle(interval);
 await seekElement(page,position);
 sought?.();
 await expect(room(page)).toHaveAttribute("data-current-passage",interval.paragraphId,{timeout:READER_WAIT_MS.followHighlight});
 await expect(page.locator(".inline-reader .reader-viewport .sonder-follow").first()).toBeVisible();
 await expect.poll(async()=>(await audio(page)).position).toBeCloseTo(position,0);
 // The highlight stays: no later look at the load's seek takes the place back.
 await page.waitForTimeout(1000);
 await expect(room(page)).toHaveAttribute("data-current-passage",interval.paragraphId);
 expect((await audio(page)).position).toBeCloseTo(position,0);
 expect((await audio(page)).paused).toBe(true);
}

/**
 * A slow upstream, as the live check's TorBox stream: the opening request gets the file's first 256 KiB (some 30 s), and
 * the rest and every read further in come only once the test lets them, so the load's seek to the saved place is still
 * being read when the seeks begin, however slow the host. It answers as the app's server does: the whole length in
 * either answer, 200 to a request without a Range and 206 to one with it. (A 206 of only the first part to a request
 * without a Range made WebKit take the file for 32 s long.) Resolves to what lets the reads through.
 */
async function slowUpstream(page:Page){
 let release!:()=>void;const released=new Promise<void>(resolve=>{release=resolve;});
 const file=readFileSync("server/demo/alice-01.mp3"),part=256*1024;
 const server=createServer(async(request,response)=>{
  const range=parseRange(request.headers.range,file.length);
  if(range==="invalid"){response.writeHead(416,{"content-range":`bytes */${file.length}`}).end();return;}
  const from=range?.start??0,to=range?.end??file.length-1;
  const at=from===0?Math.min(part,to+1):from;
  const answer=()=>response.writeHead(range?206:200,{"content-type":"audio/mpeg","accept-ranges":"bytes","content-length":to-from+1,...(range?{"content-range":`bytes ${from}-${to}/${file.length}`}:{})});
  if(from===0){answer();response.write(file.subarray(0,at));}
  await released;
  if(response.destroyed)return;
  if(from!==0)answer();
  response.end(file.subarray(at,to+1));
 });
 await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));
 upstreams.push(()=>{server.closeAllConnections();server.close();});
 const {port}=server.address() as AddressInfo;
 await page.route(/\/api\/media\/[^/?]+(\?.*)?$/,route=>route.continue({url:`http://127.0.0.1:${port}/`}).catch(()=>{}));
 return release;
}
/** The load's own seek is still being read. */
const stillRead=(page:Page)=>expect.poll(async()=>{await audioThere(page);return page.evaluate(()=>((window as any).__audio as HTMLAudioElement[]).find(a=>!!a.src)!.seeking);}).toBe(true);

test.describe("on a stream",()=>{
 // The routes below must see the media requests; the service worker would answer them first.
 test.use({serviceWorkers:"block"});

 test("paused seeks move the highlight while the load's own seek is still being read",async({page})=>{
  await instrument(page);
  const {book,saved,backwards,forwards}=await fixture(page,"Paused seek slow");
  const release=await slowUpstream(page);
  await savePlace(page,book,middle(saved));
  await page.goto("/");
  await openRead(page);
  // The held place is the saved one; the read at it is still on its way.
  await expect(room(page)).toHaveAttribute("data-current-passage",saved.paragraphId,{timeout:READER_WAIT_MS.followHighlight});
  await stillRead(page);
  expect((await audio(page)).paused).toBe(true);
  // The first seek is made over the load's own; the highlight moves when its bytes come.
  await seekTo(page,backwards,release);
  await seekTo(page,forwards);
  await seekTo(page,backwards);
  await seekTo(page,saved);
 });

 // The player's own seeks aimed the held landing already; the foot's skip, from the held place, must still move it.
 test("a paused skip from the Read face's foot moves the highlight while the load's own seek is still being read",async({page})=>{
  await instrument(page);
  const {book,intervals,saved}=await fixture(page,"Paused skip slow");
  const release=await slowUpstream(page);
  await savePlace(page,book,middle(saved));
  await page.goto("/");
  await openRead(page);
  await expect(room(page)).toHaveAttribute("data-current-passage",saved.paragraphId,{timeout:READER_WAIT_MS.followHighlight});
  const target=middle(saved)-30;
  const landed=intervals.filter(i=>i.start<=target).pop()!;
  expect(landed.paragraphId).not.toBe(saved.paragraphId);
  await expect(page.locator(".inline-reader .reader-viewport .sonder-follow").first()).toBeVisible({timeout:READER_WAIT_MS.followHighlight});
  await showReadControls(page);
  await stillRead(page);
  await page.locator(".reader-player").getByRole("button",{name:"Back 30 seconds",exact:true}).click();
  await expect(room(page)).toHaveAttribute("data-current-passage",landed.paragraphId,{timeout:READER_WAIT_MS.followHighlight});
  release();
  await expect.poll(async()=>(await audio(page)).position).toBeCloseTo(target,0);
  await page.waitForTimeout(1000);
  await expect(room(page)).toHaveAttribute("data-current-passage",landed.paragraphId);
  expect((await audio(page)).paused).toBe(true);
 });

 // The live check's exact path (#730 second round): Now playing's Read face prepares the load paused, and the
 // check seeks the first subclassed Audio with a src right after the face opens, while the TorBox stream's metadata
 // has not arrived. The load's own seek to the saved place, made from `loadedmetadata`, must not undo that seek.
 test("a paused seek made before the stream's metadata arrives moves the highlight",async({page})=>{
  await instrument(page);
  const {book,saved,backwards,forwards}=await fixture(page,"Paused seek early");
  let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});
  await page.route(/\/api\/media\/[^/?]+(\?.*)?$/,async route=>{await gate;await route.continue().catch(()=>{});});
  await savePlace(page,book,middle(saved));
  await page.goto("/");
  await openRead(page);
  await expect(textFrame(page.locator(".inline-reader"))).toBeVisible();
  await expect.poll(async()=>(await audio(page)).src).toContain("/api/media/");
  // One element plays: the check's find(a=>a.src) is the player's element, not a stale one.
  expect(await page.evaluate(()=>((window as any).__audio as HTMLAudioElement[]).filter(a=>!!a.src).length)).toBe(1);
  const early=await page.evaluate(position=>{const a=((window as any).__audio as HTMLAudioElement[]).find(a=>!!a.src)!;const ready=a.readyState;a.currentTime=position;return ready;},middle(backwards));
  expect(early).toBe(0);
  release();
  await expect(room(page)).toHaveAttribute("data-current-passage",backwards.paragraphId,{timeout:READER_WAIT_MS.followHighlight});
  await expect.poll(async()=>(await audio(page)).position).toBeCloseTo(middle(backwards),0);
  await page.waitForTimeout(1000);
  await expect(room(page)).toHaveAttribute("data-current-passage",backwards.paragraphId);
  expect((await audio(page)).paused).toBe(true);
  await seekTo(page,forwards);
  await seekTo(page,backwards);
  await seekTo(page,saved);
 });

 /** Read opened on the saved place, with the load's own seek there landed. */
 async function landed(page:Page,name:string){
  await instrument(page);
  const made=await fixture(page,name),{book,saved}=made;
  await savePlace(page,book,middle(saved));
  await page.goto("/");
  await openRead(page);
  await expect(room(page)).toHaveAttribute("data-current-passage",saved.paragraphId,{timeout:READER_WAIT_MS.followHighlight});
  await expect.poll(async()=>(await audio(page)).position).toBeCloseTo(middle(saved),0);
  return made;
 }
 test("paused seeks move the highlight once the load's seek has landed",async({page})=>{
  const {backwards,forwards}=await landed(page,"Paused seek landed");
  await seekTo(page,backwards);
  await seekTo(page,forwards);
  await page.screenshot({path:`artifacts/reader-paused-seek-390-${test.info().project.name}.png`});
 });
 test("paused seeks move the highlight after the window grew to a desktop's",async({page})=>{
  const {saved,backwards}=await landed(page,"Paused seek wide");
  await page.setViewportSize({width:1280,height:800});
  await seekTo(page,backwards);
  await page.screenshot({path:`artifacts/reader-paused-seek-1280-${test.info().project.name}.png`});
  await seekTo(page,saved);
 });
});

// #593's case: a device copy played from a Blob of 4 MiB chunks, which Firefox reads only forward, so the load's
// seek to the saved place landed short and was held. Its fix must stay (now-playing-faces.spec.ts checks the switch).
// With the service worker controlling the page the copy now plays from the worker's ranges (#783); paused seeks on
// it must still move the highlight.
async function onDeviceCopy(page:Page,name:string){
 await instrument(page);
 const made=await fixture(page,name),{book,saved}=made;
 await savePlace(page,book,middle(saved));
 await page.goto("/");
 await page.evaluate(async()=>{await navigator.serviceWorker.ready;});
 await page.reload();
 await page.waitForFunction(()=>!!navigator.serviceWorker.controller);
 await openListen(page);
 const keep=listenFace(page).getByRole("switch",{name:"Keep on this device",exact:true});
 await keep.click();
 await expect(keep).toHaveAttribute("aria-checked","true");
 await expect(page.locator("#listen-keep-line")).toHaveText(/^Audiobook and ebook · /,{timeout:30_000});
 // A fresh load from the device copy: the saved place is sought from loadedmetadata, where Firefox lands it short.
 await page.goto("about:blank");
 await page.goto("/");
 await openRead(page);
 await expectPlaysDeviceCopy(page,async()=>(await audio(page)).src,book.tracks[0].id);
 await expect(room(page)).toHaveAttribute("data-current-passage",saved.paragraphId,{timeout:READER_WAIT_MS.followHighlight});
 return made;
}
test("paused seeks from the saved place move the highlight on a device copy",async({page})=>{
 const {backwards,forwards}=await onDeviceCopy(page,"Paused seek device");
 await seekTo(page,backwards);
 await seekTo(page,forwards);
});
test("paused seeks back to the saved place move the highlight on a device copy",async({page})=>{
 const {saved,backwards,forwards}=await onDeviceCopy(page,"Paused seek device back");
 await seekTo(page,forwards);
 await seekTo(page,backwards);
 await seekTo(page,saved);
});
