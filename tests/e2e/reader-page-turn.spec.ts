// @projects firefox, webkit-iphone-page-turn, webkit-iphone-now-playing
import {test,expect,type Page,type Locator,type TestInfo} from "@playwright/test";
import {mkdirSync,readFileSync} from "node:fs";
import {randomUUID} from "node:crypto";
import {longBookFixture} from "../long-book-fixture";
import {interpolateWordTimes} from "../../src/word-timing";
import { READER_WAIT_MS,timedWait} from "./timing";
import {highlightShown} from "./reader-view";
import {showControls} from "./reader-bands";
import {longSentence,pageTurnFixture,PACED_CHARACTERS_PER_SECOND} from "../page-turn-fixture";
import {closeAppearance,openAppearance,setStepper} from "./reader-appearance";
import {openRead} from "./now-playing";
import { installReaderFrames } from "./reader-frames";
import { tapHead } from "./reader-controls";
// The page turns inside a sentence that crosses a page (#508, spec #503): in Page mode, when the narration's
// reported position reaches the first word on the next page. The narration's position is set on the player's
// audio element without playing it (headless Firefox plays no audio in this suite).
test.use({serviceWorkers:"block"});
installReaderFrames(test);
const imported:string[]=[];
test.beforeEach(async({page})=>{
 await page.addInitScript(()=>{
  const audio:HTMLAudioElement[]=[];(window as any).__turnAudio=audio;
  const NativeAudio=window.Audio;
  window.Audio=class extends NativeAudio{constructor(src?:string){super(src);audio.push(this);}};
  // The fonts of the page, before the text's words are read (#588): the prepared text is in the app's own document.
  (window as any).__sectionFontsReady=async()=>{await document.fonts.ready;};
 });
});
// A slow phone's processor, opt-in (#664): SONDER_PAGE_TURN_CPU_THROTTLE=4 slows Chromium's page four times through
// DevTools' CPU throttling for every test here, the proof that a turn's timing holds without load on the host. A test
// tagged @own-throttle sets its own rates, which a second throttle would compound.
const cpuThrottle=Number(process.env.SONDER_PAGE_TURN_CPU_THROTTLE||0);
test.beforeEach(async({page},testInfo)=>{
 if(cpuThrottle>1&&testInfo.project.name==="chromium"&&!testInfo.tags.includes("@own-throttle"))await(await page.context().newCDPSession(page)).send("Emulation.setCPUThrottlingRate",{rate:cpuThrottle});
});
test.afterEach(async({page})=>{
 await page.unrouteAll({behavior:"wait"});
 for(const id of imported.splice(0))expect((await page.request.delete(`/api/library/${id}`)).ok()).toBe(true);
});
// A book of full-length chapters (#428): 3 chapters of 600 sentences (only chapter 1 is read here, and the
// prepared text's first part holds chapters 1 and 2, so more of them add only the time to prepare them), in paragraphs of six; one narration file whose
// map covers the first 150 sentences of chapter 1 (0–300 s, 2 s each). At 390 by 844 with the bundled Literata a
// page holds about a dozen of its sentences, so sentences of chapter 1 cross pages: the test finds the first one
// whose break falls inside it (not on its first or last two words) by reading the word boxes the reader rendered.
async function longBook(page:Page,title:string){
 const response=await page.request.post("/api/import",{multipart:{title,author:"Reader QA",file0:{name:"Narration.mp3",mimeType:"audio/mpeg",buffer:readFileSync("server/demo/alice-01.mp3")}}});
 expect(response.ok()).toBe(true);
 const id=(await response.json()).id;imported.push(id);
 const book=(await(await page.request.get("/api/books")).json()).find((b:any)=>b.id===id);
 const uploaded=await page.request.post(`/api/ebooks/import?workId=${book.workId}`,{multipart:{file:{name:"Long.epub",mimeType:"application/epub+zip",buffer:await longBookFixture({chapters:3,sentences:600,title})}}});
 expect(uploaded.ok()).toBe(true);
 const ebook=(await uploaded.json()).id;
 const manifest=await(await page.request.get(`/api/reader/${ebook}`)).json();
 const created=await page.request.post("/api/alignments",{data:{ebookId:ebook,recordingId:book.recordingId,pairings:[
  {section:manifest.sections[0].index,trackId:book.tracks[0].id,start:0,duration:300},
 ]}});
 expect(created.ok()).toBe(true);
 await expect.poll(async()=>(await(await page.request.get(`/api/alignments?ebookId=${ebook}`)).json()).jobs[0]?.sectionsDone.length,{timeout:30000}).toBe(1);
 const jobs=(await(await page.request.get(`/api/alignments?ebookId=${ebook}`)).json()).jobs;
 const map=await(await page.request.get(`/api/alignments/${jobs[0].id}/map`)).json();
 const fragments=new Map<string,any>(manifest.sections.flatMap((s:any)=>s.paragraphs.map((p:any)=>[p.id,p])));
 const intervals=map.intervals.filter((i:any)=>i.section===manifest.sections[0].index).sort((a:any,b:any)=>a.start-b.start);
 return {book,ebook,intervals,text:(interval:any)=>String(fragments.get(interval.paragraphId).text).trim()};
}
async function withReader(page:Page,reader:object,run:()=>Promise<void>){
 const appearance=await(await page.request.get("/api/appearance")).json();
 await page.request.put("/api/appearance",{data:{...appearance,reader:{...appearance.reader,...reader}}});
 try{await run();}finally{await page.request.put("/api/appearance",{data:appearance});}
}
// The player paused at `position` on `interval`, then the inline reader opened from the home page; it follows that sentence.
async function openAt(page:Page,book:any,interval:any,position:number){
 await page.goto("about:blank");
 const books=await(await page.request.get("/api/books")).json();
 const previous=books.find((b:any)=>b.recordingId===book.recordingId)?.progress?.updatedAt||0;
 const response=await page.request.post("/api/progress",{data:{recordingId:book.recordingId,trackId:book.tracks[0].id,position,duration:book.tracks[0].duration,updatedAt:Math.max(Date.now(),previous+1)}});
 expect(response.ok()).toBe(true);
 await page.goto("/");
 await openRead(page);
 const room=page.locator(".inline-reader");
 await timedWait("follow-highlight",()=>expect(room).toHaveAttribute("data-current-passage",interval.paragraphId,{timeout:READER_WAIT_MS.followHighlight}),{testName:test.info().title});
 await expect.poll(()=>highlightShown(room),{timeout:READER_WAIT_MS.followHighlight}).toBe(true);
 return room;
}
// The narration's reported position, set on the paused audio element as a seek would: the player reads it on timeupdate.
async function narrateAt(page:Page,position:number){
 await expect.poll(()=>page.evaluate((position)=>{
  const audio=((window as any).__turnAudio as HTMLAudioElement[]).find(a=>!!a.src);
  if(!audio||audio.readyState<1||!Number.isFinite(audio.duration))return null;
  audio.currentTime=position;
  audio.dispatchEvent(new Event("timeupdate"));
  return audio.currentTime;
 },position),{timeout:READER_WAIT_MS.followHighlight}).toBeCloseTo(position,3);
}
// Word `word` of the sentence `sentence` in the prepared text: its page (the left edge of its first box divided by the
// page width, as the columns page), whether it is drawn inside the reader's page now, and whether the follow highlight covers it.
async function wordState(room:Locator,sentence:string,word:number){
 return room.locator(".reader-viewport").evaluate(async(host,{sentence,word})=>{
  // The section's fonts first: a layout measured with a fallback font breaks elsewhere (WebKit loads them late).
  await (window as any).__sectionFontsReady(host);
  const bounds=host.getBoundingClientRect();
  for(const frame of (window as any).__readerFrames(host)){
   const doc=frame.contentDocument,box=frame.getBoundingClientRect();
   if(!doc?.body)continue;
   const walker=doc.createTreeWalker(doc.body,NodeFilter.SHOW_TEXT);
   for(let node=walker.nextNode();node;node=walker.nextNode()){
    const at=node.textContent!.indexOf(sentence);
    if(at<0)continue;
    const starts=[...sentence.matchAll(/\S+/g)].map(m=>m.index!);
    const range=doc.createRange();range.setStart(node,at+starts[word]!);range.setEnd(node,at+starts[word]!+1);
    const rect=[...range.getClientRects()].find(r=>r.width>0)!;
    const screen={left:box.left+rect.left,right:box.left+rect.right,top:box.top+rect.top,bottom:box.top+rect.bottom};
    const overlap=(r:{left:number;right:number;top:number;bottom:number},b:{left:number;right:number;top:number;bottom:number})=>
     Math.min(r.right,b.right)-Math.max(r.left,b.left)>0.5&&Math.min(r.bottom,b.bottom)-Math.max(r.top,b.top)>0.5;
    // The highlight: the sentence's own marked spans.
    const marks=[...host.querySelectorAll(".sonder-follow")].flatMap(span=>[...span.getClientRects()]);
    return {
     page:Math.floor((rect.left+(doc.defaultView?.scrollX??0))/host.clientWidth),
     shown:overlap(screen,bounds),
     highlighted:marks.some(mark=>overlap(screen,mark)),
    };
   }
  }
  return null;
 },{sentence,word});
}
const shown=async(room:Locator,sentence:string,word:number)=>(await wordState(room,sentence,word))?.shown??false;
// The first mapped sentence of chapter 1 (after the first few) that crosses a page, with its break inside it,
// starting on page `fromPage` of the chapter or later.
async function crossingSentence(room:Locator,intervals:any[],text:(interval:any)=>string,fromPage=0){
 // Twenty sentences at a time, each batch read in one walk over the text.
 let layouts:(Layout|null)[]=[];
 for(const [at,interval] of intervals.entries()){
  if(at%20===0)layouts=await layoutsOf(room,intervals.slice(at,at+20).map(text));
  if(at<3||at>=intervals.length-2)continue;
  const sentence=text(interval),laid=layouts[at%20]?.words;
  if(!laid)continue;
  const count=laid.length,first=laid[0]!,last=laid.at(-1)!;
  if(last.page===first.page||first.page<fromPage)continue;
  const breakWord=laid.findIndex(word=>word.page>first.page);
  if(last.page!==first.page+1||breakWord<2||breakWord>count-3)continue;
  const words=[...sentence.matchAll(/\S+/g)].map(m=>({text:m[0]}));
  // The break's time: the estimated start of its word, as the reader interpolates it.
  const breakTime=interpolateWordTimes(words,interval.start,interval.end)[breakWord]!.start;
  // Room on both sides of the break for the narration to sit before and after it (the bands of #587 move the breaks).
  if(breakTime-interval.start<=.3||interval.end-breakTime<=.3)continue;
  return {interval,next:intervals[at+1],sentence,breakWord,breakTime,firstPage:first.page};
 }
 throw new Error("no sentence of chapter 1 crosses a page inside it at this size");
}
const expectStays=async(page:Page,check:()=>Promise<boolean>)=>{
 // Nothing should change: sampled for a second and a half.
 for(let i=0;i<6;i++){expect(await check()).toBe(true);await page.waitForTimeout(250);}
};


test("in Page mode the page turns inside a crossing sentence when the narration reaches its first word on the next page",async({page},testInfo)=>{
 const {book,intervals,text}=await longBook(page,`Page turn ${testInfo.repeatEachIndex} ${randomUUID()}`);
 await withReader(page,{mode:"paginated",font:"serif"},async()=>{
  // Opened on the first sentence to find the crossing one; then reopened on it at its start.
  let room=await openAt(page,book,intervals[0],intervals[0].start+.05);
  const crossing=await crossingSentence(room,intervals,text);
  const {interval,next,sentence,breakWord,breakTime}=crossing;
  expect(breakTime-interval.start).toBeGreaterThan(.3);
  expect(interval.end-breakTime).toBeGreaterThan(.3);
  room=await openAt(page,book,interval,interval.start+.05);
  const back=room.getByRole("button",{name:"Back to narration",exact:true,includeHidden:true});
  // Not turned at the sentence's start: its first word is on the page, the break's word is not.
  expect(await shown(room,sentence,0)).toBe(true);
  expect(await shown(room,sentence,breakWord)).toBe(false);
  // Both parts of the sentence are highlighted, each on its page: the first part is on the page shown.
  expect((await wordState(room,sentence,0))!.highlighted).toBe(true);
  expect((await wordState(room,sentence,breakWord))!.highlighted).toBe(true);
  // Just before the break's time: no turn.
  await narrateAt(page,breakTime-.2);
  await expectStays(page,async()=>await shown(room,sentence,0)&&!await shown(room,sentence,breakWord));
  // At the break's time the page turns, inside the sentence: it does not wait for the next one.
  await narrateAt(page,breakTime+.02);
  await expect.poll(()=>shown(room,sentence,breakWord),{timeout:READER_WAIT_MS.followHighlight}).toBe(true);
  expect(await shown(room,sentence,0)).toBe(false);
  await expect(room).toHaveAttribute("data-current-passage",interval.paragraphId);
  expect(breakTime+.02).toBeLessThan(next.start);
  // The second part is highlighted on the page now shown.
  expect((await wordState(room,sentence,breakWord))!.highlighted).toBe(true);
  expect(await highlightShown(room)).toBe(true);
  // The automatic turn is not the reader's own navigation: still following, and a pause (no new position) keeps the page.
  await expect(back).toBeDisabled();
  await expectStays(page,async()=>await shown(room,sentence,breakWord)&&!await shown(room,sentence,0));
 });
});

test("in Page mode a jump back over the break inside a sentence turns back, one past it turns on, and the next sentence is followed",async({page},testInfo)=>{
 const {book,intervals,text}=await longBook(page,`Page turn jumps ${testInfo.repeatEachIndex} ${randomUUID()}`);
 await withReader(page,{mode:"paginated",font:"serif"},async()=>{
  let room=await openAt(page,book,intervals[0],intervals[0].start+.05);
  const {interval,next,sentence,breakWord,breakTime}=await crossingSentence(room,intervals,text);
  room=await openAt(page,book,interval,interval.start+.05);
  const back=room.getByRole("button",{name:"Back to narration",exact:true,includeHidden:true});
  // Turned at the break first.
  await narrateAt(page,breakTime+.02);
  await expect.poll(()=>shown(room,sentence,breakWord),{timeout:READER_WAIT_MS.followHighlight}).toBe(true);
  // A jump back to before the break shows the first page; a jump past it the second.
  await narrateAt(page,interval.start+.1);
  await expect.poll(()=>shown(room,sentence,0),{timeout:READER_WAIT_MS.followHighlight}).toBe(true);
  expect(await shown(room,sentence,breakWord)).toBe(false);
  await narrateAt(page,interval.end-.1);
  await expect.poll(()=>shown(room,sentence,breakWord),{timeout:READER_WAIT_MS.followHighlight}).toBe(true);
  expect(await shown(room,sentence,0)).toBe(false);
  await expect(back).toBeDisabled();
  // Following goes on after the turn: the next sentence is followed and highlighted.
  await narrateAt(page,next.start+.05);
  await expect(room).toHaveAttribute("data-current-passage",next.paragraphId,{timeout:READER_WAIT_MS.followHighlight});
  await expect.poll(()=>highlightShown(room),{timeout:READER_WAIT_MS.followHighlight}).toBe(true);
  await expect(back).toBeDisabled();
 });
});

test("a page turned by hand inside a crossing sentence turns nothing until Back to narration, which shows the narrated word's page",async({page},testInfo)=>{
 const {book,intervals,text}=await longBook(page,`Page turn by hand ${testInfo.repeatEachIndex} ${randomUUID()}`);
 await withReader(page,{mode:"paginated",font:"serif"},async()=>{
  let room=await openAt(page,book,intervals[0],intervals[0].start+.05);
  // Not on the chapter's first page, so that a page back by hand goes to a page of its own.
  const {interval,sentence,breakWord,breakTime}=await crossingSentence(room,intervals,text,1);
  room=await openAt(page,book,interval,interval.start+.05);
  const back=room.getByRole("button",{name:"Back to narration",exact:true,includeHidden:true});
  expect(await shown(room,sentence,0)).toBe(true);
  // A tap on the page's left edge turns back a page by hand: paged away.
  const box=(await room.locator(".reader-viewport").boundingBox())!;
  await page.mouse.click(box.x+20,box.y+box.height/2);
  await expect(back).toBeEnabled();
  await expect.poll(()=>shown(room,sentence,0)).toBe(false);
  // The narration passes the break: nothing turns.
  await narrateAt(page,breakTime+.3);
  await expectStays(page,async()=>!await shown(room,sentence,0)&&!await shown(room,sentence,breakWord));
  await expect(back).toBeEnabled();
  // Back to narration shows the page of the word being narrated: the second part, not the sentence's start.
  await showControls(page,room);
  await back.click();
  await expect.poll(()=>shown(room,sentence,breakWord),{timeout:READER_WAIT_MS.followHighlight}).toBe(true);
  expect(await shown(room,sentence,0)).toBe(false);
  await expect(room).toHaveAttribute("data-current-passage",interval.paragraphId);
  await expect(back).toBeDisabled();
  expect((await wordState(room,sentence,breakWord))!.highlighted).toBe(true);
 });
});

test("in Scroll mode a crossing sentence moves nothing inside it, as before",async({page},testInfo)=>{
 const {book,intervals,text}=await longBook(page,`Page turn scroll ${testInfo.repeatEachIndex} ${randomUUID()}`);
 // The crossing sentence as Page mode lays it out.
 let crossing:Awaited<ReturnType<typeof crossingSentence>>;
 await withReader(page,{mode:"paginated",font:"serif"},async()=>{
  const room=await openAt(page,book,intervals[0],intervals[0].start+.05);
  crossing=await crossingSentence(room,intervals,text);
 });
 await withReader(page,{mode:"scroll",font:"serif"},async()=>{
  const {interval,sentence,breakTime}=crossing!;
  const room=await openAt(page,book,interval,interval.start+.05);
  const view=()=>room.locator(".reader-viewport").evaluate(host=>{
   const container=host.querySelector(".prepared-scroll") as HTMLElement|null;
   return `${container?.scrollLeft}:${container?.scrollTop}`;
  });
  const before=await view();
  expect(await shown(room,sentence,0)).toBe(true);
  await narrateAt(page,breakTime+.3);
  await narrateAt(page,interval.end-.1);
  // The same sentence stays narrated and highlighted, and the view does not move inside it.
  await expectStays(page,async()=>await view()===before);
  await expect(room).toHaveAttribute("data-current-passage",interval.paragraphId);
  expect(await highlightShown(room)).toBe(true);
 });
});

// #509: the turn inside a sentence beyond one plain break. The page-turn fixture (tests/page-turn-fixture.ts) holds a
// sentence over three pages, sentences that are mostly one long hyphenated word and sentences with a picture between
// their halves; its chapters are narrated at reading pace, so each word has a time of its own.
async function turnBook(page:Page,title:string){
 const response=await page.request.post("/api/import",{multipart:{title,author:"Reader QA",file0:{name:"Narration.mp3",mimeType:"audio/mpeg",buffer:readFileSync("server/demo/alice-01.mp3")}}});
 expect(response.ok()).toBe(true);
 const id=(await response.json()).id;imported.push(id);
 const book=(await(await page.request.get("/api/books")).json()).find((b:any)=>b.id===id);
 const uploaded=await page.request.post(`/api/ebooks/import?workId=${book.workId}`,{multipart:{file:{name:"Turns.epub",mimeType:"application/epub+zip",buffer:await pageTurnFixture({title})}}});
 expect(uploaded.ok()).toBe(true);
 const ebook=(await uploaded.json()).id;
 const manifest=await(await page.request.get(`/api/reader/${ebook}`)).json();
 // One pairing per chapter, one after the other on the narration file, each as long as the fixture narrates it.
 let start=0;
 const pairings=manifest.sections.map((section:any)=>{
  const duration=section.paragraphs.reduce((sum:number,p:any)=>sum+Math.max(1,p.text.length/PACED_CHARACTERS_PER_SECOND),0)+2;
  const pairing={section:section.index,trackId:book.tracks[0].id,start,duration};
  start+=duration;
  return pairing;
 });
 expect(start).toBeLessThan(book.tracks[0].duration);
 const created=await page.request.post("/api/alignments",{data:{ebookId:ebook,recordingId:book.recordingId,pairings}});
 expect(created.ok()).toBe(true);
 await expect.poll(async()=>(await(await page.request.get(`/api/alignments?ebookId=${ebook}`)).json()).jobs[0]?.sectionsDone.length,{timeout:30000}).toBe(manifest.sections.length);
 const jobs=(await(await page.request.get(`/api/alignments?ebookId=${ebook}`)).json()).jobs;
 const map=await(await page.request.get(`/api/alignments/${jobs[0].id}/map`)).json();
 const fragments=new Map<string,any>(manifest.sections.flatMap((s:any)=>s.paragraphs.map((p:any)=>[p.id,p])));
 const chapter=(index:number)=>map.intervals.filter((i:any)=>i.section===manifest.sections[index].index).sort((a:any,b:any)=>a.start-b.start);
 return {book,ebook,chapter,text:(interval:any)=>String(fragments.get(interval.paragraphId).text).trim()};
}
type Box={left:number;right:number;top:number;bottom:number};
type LaidWord={text:string;page:number;x:number;shown:boolean;highlighted:boolean;split:{at:number;page:number;shown:boolean}|null};
// Every word of `sentence` as drawn now: its page (the left edge of its first character's box over the page step, the
// reader's own measure), whether it is on the page shown and highlighted, and for a word hyphenated across a page the
// first of its characters on the later page. Also the page of each picture in the sentence's paragraph, with the
// number of the sentence's words before it. Read character by character, not with the reader's search.
type Layout={words:LaidWord[];pictures:{page:number;before:number;shown:boolean}[];step:number};
const layoutOf=async(room:Locator,sentence:string)=>(await layoutsOf(room,[sentence]))[0]!;
/** The layouts of several sentences, from one walk over the text: null for a sentence that is in no paragraph. */
async function layoutsOf(room:Locator,sentences:string[]){
 return room.locator(".reader-viewport").evaluate(async(host,sentences)=>{
  const found:(Layout|null)[]=sentences.map(()=>null);
  // The section's fonts first: a layout measured with a fallback font breaks elsewhere (WebKit loads them late).
  await (window as any).__sectionFontsReady(host);
  const bounds=host.getBoundingClientRect(),step=host.clientWidth;
  const overlap=(r:Box,b:Box)=>Math.min(r.right,b.right)-Math.max(r.left,b.left)>0.5&&Math.min(r.bottom,b.bottom)-Math.max(r.top,b.top)>0.5;
  // The highlight: the sentence's own marked spans.
  const marks=[...host.querySelectorAll(".sonder-follow")].flatMap(span=>[...span.getClientRects()]);
  for(const frame of (window as any).__readerFrames(host)){
   const doc=frame.contentDocument,box=frame.getBoundingClientRect();
   if(!doc?.body)continue;
   const scroll=doc.defaultView?.scrollX??0;
   for(const block of doc.body.querySelectorAll("p")){
    // The block's characters with whitespace collapsed as the server reads the text.
    const chars:{node:Node;offset:number;ch:string}[]=[];
    const walker=doc.createTreeWalker(block,NodeFilter.SHOW_TEXT);
    let space=true;
    for(let node=walker.nextNode();node;node=walker.nextNode())
     for(let offset=0;offset<node.textContent!.length;offset++){
      const ch=node.textContent![offset]!;
      if(/\s/.test(ch)){if(!space)chars.push({node,offset,ch:" "});space=true;}
      else{chars.push({node,offset,ch});space=false;}
     }
    const text=chars.map(c=>c.ch).join("");
    for(const [number,sentence] of sentences.entries()){
    const at=found[number]?-1:text.indexOf(sentence);
    if(at<0)continue;
    const rectOf=(c:{node:Node;offset:number})=>{const r=doc.createRange();r.setStart(c.node,c.offset);r.setEnd(c.node,c.offset+1);return [...r.getClientRects()].find(x=>x.width>0||x.height>0)!;};
    const pageOf=(r:Box)=>Math.floor((r.left+scroll)/step);
    const onScreen=(r:Box)=>({left:box.left+r.left,right:box.left+r.right,top:box.top+r.top,bottom:box.top+r.bottom});
    const tokens=[...sentence.matchAll(/\S+/g)];
    const words=tokens.map(m=>{
     const rects=[...m[0]].map((_,k)=>rectOf(chars[at+m.index!+k]!));
     const page=pageOf(rects[0]!),later=rects.findIndex(r=>pageOf(r)>page);
     return {
      text:m[0],page,x:rects[0]!.left+scroll,
      shown:overlap(onScreen(rects[0]!),bounds),
      highlighted:marks.some(mark=>overlap(onScreen(rects[0]!),mark)),
      split:later<0?null:{at:later,page:pageOf(rects[later]!),shown:overlap(onScreen(rects[later]!),bounds)},
     };
    });
    const pictures=[...block.querySelectorAll("img")].map(img=>({
     page:pageOf(img.getBoundingClientRect()),
     before:tokens.filter(m=>!!(chars[at+m.index!]!.node.compareDocumentPosition(img)&Node.DOCUMENT_POSITION_FOLLOWING)).length,
     shown:overlap(onScreen(img.getBoundingClientRect()),bounds),
    }));
    found[number]={words,pictures,step};
    }
    if(found.every(Boolean))return found;
   }
  }
  return found;
 },sentences) as Promise<(Layout|null)[]>;
}
// The places where the page of the narrated text changes inside the sentence, with their estimated times: a word that
// starts on a later page than the word before it, or the first character of a word hyphenated across a page on the
// later one, at that share of the word's time.
function breaksOf(words:LaidWord[],interval:{start:number;end:number}){
 const timed=interpolateWordTimes(words,interval.start,interval.end);
 const breaks:{word:number;character:number;page:number;time:number}[]=[];
 let page=words[0]!.page;
 for(const [index,word] of words.entries()){
  if(word.page>page)breaks.push({word:index,character:0,page:word.page,time:timed[index]!.start});
  page=word.page;
  if(word.split){
   const t=timed[index]!;
   breaks.push({word:index,character:word.split.at,page:word.split.page,time:t.start+(t.end-t.start)*word.split.at/word.text.length});
   page=word.split.page;
  }
 }
 return breaks;
}
// Whether the text that starts at each of `places` (a break, or the sentence's start) is on the page shown, all read
// from one layout.
async function placesShown(room:Locator,sentence:string,places:{word:number;character:number}[]){
 const words=(await layoutOf(room,sentence))?.words;
 return places.map(place=>{const word=words?.[place.word];return !!word&&(place.character?word.split?.shown??false:word.shown);});
}
const placeShown=async(room:Locator,sentence:string,place:{word:number;character:number})=>(await placesShown(room,sentence,[place]))[0]!;
// Waits until a new layout holds still: the sentence's breaks the same for a second, and its start on the page shown.
async function settledLayout(room:Locator,sentence:string,interval:any){
 let last="";
 await expect.poll(async()=>{
  const layout=await layoutOf(room,sentence);
  const key=layout?`${JSON.stringify(breaksOf(layout.words,interval).map(item=>[item.word,item.character]))}:${layout.words[0]!.shown}`:"";
  const still=!!layout&&key===last&&layout.words[0]!.shown;
  last=key;
  return still;
 },{timeout:READER_WAIT_MS.followHighlight,intervals:[1000]}).toBe(true);
}
const sentenceStart={word:0,character:0};
// The page shown is the one that holds `place`, and no other part of the sentence: checked for each break.
async function expectShowing(room:Locator,sentence:string,parts:{word:number;character:number}[],at:number){
 let shown:boolean[]=[];
 await expect.poll(async()=>{shown=await placesShown(room,sentence,parts);return shown[at];},{timeout:READER_WAIT_MS.followHighlight}).toBe(true);
 expect(shown,`only part ${at} is shown`).toEqual(parts.map((_,index)=>index===at));
}
// Screenshots of the turns for the pull request, when SONDER_SHOTS_DIR names a folder (#509).
const SHOTS=process.env.SONDER_SHOTS_DIR;
async function shot(page:Page,name:string){
 if(!SHOTS)return;
 mkdirSync(SHOTS,{recursive:true});
 await page.screenshot({path:`${SHOTS}/${name}-${test.info().project.name}.png`});
}
// Opens the reader on `interval`, paused just after its start: the page that holds its first word.
async function followAt(page:Page,book:any,interval:any,sentence:string){
 const room=await openAt(page,book,interval,interval.start+.01);
 expect(await placeShown(room,sentence,sentenceStart)).toBe(true);
 return room;
}
// Back to narration is in the foot's row, which shows with the controls (#587); its state is read while it is hidden.
const back=(room:Locator)=>room.getByRole("button",{name:"Back to narration",exact:true,includeHidden:true});
// Turns at each break of the sentence as laid out now, from its start: just before each break's time the page
// stays, just after it the page that holds the break is shown, and no turn waits for the next sentence.
async function expectTurnsAtEachBreak(page:Page,room:Locator,interval:any,next:any,sentence:string,most=Infinity,shots=""){
 const layout=(await layoutOf(room,sentence))!;
 const breaks=breaksOf(layout.words,interval),parts=[sentenceStart,...breaks];
 for(const [index,item] of breaks.slice(0,most).entries()){
  const previous=index?breaks[index-1]!.time:interval.start;
  expect(item.time-previous,`time before break ${index}`).toBeGreaterThan(.1);
  await narrateAt(page,item.time-.05);
  await expectStays(page,async()=>{const [here,after]=await placesShown(room,sentence,[parts[index]!,item]);return here!&&!after;});
  if(shots)await shot(page,`${shots}-turn${index+1}-before`);
  await narrateAt(page,item.time+.02);
  await expectShowing(room,sentence,parts,index+1);
  if(shots)await shot(page,`${shots}-turn${index+1}-after`);
  await expect(room).toHaveAttribute("data-current-passage",interval.paragraphId);
  expect(item.time+.02).toBeLessThan(next.start);
  // Each part of the sentence is highlighted on its page.
  const word=(await layoutOf(room,sentence))!.words[item.word]!;
  expect(item.character?true:word.highlighted).toBe(true);
  expect(await highlightShown(room)).toBe(true);
  await expect(back(room)).toBeDisabled();
 }
 return breaks;
}

test("a sentence over three pages turns at each page's end, and a jump back over both breaks shows its first page",async({page},testInfo)=>{
 const {book,chapter,text}=await turnBook(page,`Three pages ${testInfo.repeatEachIndex} ${randomUUID()}`);
 const intervals=chapter(0),at=intervals.findIndex((i:any)=>text(i)===longSentence(45));
 expect(at).toBeGreaterThan(0);
 const interval=intervals[at],next=intervals[at+1],sentence=text(interval);
 await withReader(page,{mode:"paginated",font:"serif"},async()=>{
  const room=await followAt(page,book,interval,sentence);
  const breaks=await expectTurnsAtEachBreak(page,room,interval,next,sentence,Infinity,"three-pages");
  // Over three pages or more: it turned at least twice, each time to the next page.
  expect(breaks.length).toBeGreaterThanOrEqual(2);
  breaks.forEach((item,index)=>expect(item.page).toBe((index?breaks[index-1]!.page:(breaks[0]!.page-1))+1));
  // A jump back to the sentence's start, over every break, shows its first page; a jump to its end the last.
  const parts=[sentenceStart,...breaks];
  await narrateAt(page,interval.start+.05);
  await expectShowing(room,sentence,parts,0);
  await narrateAt(page,interval.end-.05);
  await expectShowing(room,sentence,parts,parts.length-1);
  await expect(back(room)).toBeDisabled();
 });
});

test("a sentence with a picture in it turns at the word the picture pushed to the next page",async({page},testInfo)=>{
 const {book,chapter,text}=await turnBook(page,`Picture turn ${testInfo.repeatEachIndex} ${randomUUID()}`);
 const intervals=chapter(2);
 await withReader(page,{mode:"paginated",font:"serif",size:26},async()=>{
  let room=await openAt(page,book,intervals[0],intervals[0].start+.01);
  // The first sentence whose picture did not fit on its page: the picture and the words after it are on the next.
  let found:{interval:any;next:any;sentence:string;pushed:number}|null=null;
  for(const [index,interval] of intervals.entries()){
   const sentence=text(interval);
   if(!sentence.startsWith("Picture")||index>=intervals.length-1)continue;
   const layout=await layoutOf(room,sentence);
   if(!layout||layout.pictures.length!==1)continue;
   const picture=layout.pictures[0]!,words=layout.words;
   if(words[0]!.page!==words[picture.before-1]!.page||picture.page!==words[0]!.page+1||words[picture.before]!.page!==picture.page)continue;
   found={interval,next:intervals[index+1],sentence,pushed:picture.before};
   break;
  }
  expect(found,"a sentence whose picture is pushed to the next page").not.toBeNull();
  const {interval,next,sentence,pushed}=found!;
  room=await followAt(page,book,interval,sentence);
  const breaks=await expectTurnsAtEachBreak(page,room,interval,next,sentence,Infinity,"picture");
  // One turn, at the first word after the picture: the picture is shown with it, on the later page.
  expect(breaks.map(item=>item.word)).toEqual([pushed]);
  expect((await layoutOf(room,sentence))!.pictures[0]!.shown).toBe(true);
 });
});

test("a word hyphenated across the page turns inside the word's time, at its first character on the later page",async({page},testInfo)=>{
 const {book,chapter,text}=await turnBook(page,`Hyphen turn ${testInfo.repeatEachIndex} ${randomUUID()}`);
 const intervals=chapter(1);
 await withReader(page,{mode:"paginated",font:"serif"},async()=>{
  let room=await openAt(page,book,intervals[0],intervals[0].start+.01);
  // The first sentence that starts on one page and whose long hyphenated word goes on on the next.
  let found:{interval:any;next:any;sentence:string;word:number}|null=null;
  for(const [index,interval] of intervals.entries()){
   const sentence=text(interval);
   if(!sentence.includes("-like")||index>=intervals.length-1)continue;
   const words=(await layoutOf(room,sentence))?.words;
   const word=words?.findIndex(w=>w.text.includes("-like"))??-1;
   if(!words||word<0||!words[word]!.split||words[word]!.page!==words[0]!.page||words.slice(word+1).some(w=>w.page!==words[word]!.split!.page))continue;
   found={interval,next:intervals[index+1],sentence,word};
   break;
  }
  expect(found,"a sentence whose hyphenated word crosses a page").not.toBeNull();
  const {interval,next,sentence,word}=found!;
  room=await followAt(page,book,interval,sentence);
  const layout=(await layoutOf(room,sentence))!;
  const timed=interpolateWordTimes(layout.words,interval.start,interval.end)[word]!;
  // The word starts on the page shown: at its start nothing turns.
  await narrateAt(page,timed.start+.02);
  await expectStays(page,async()=>await placeShown(room,sentence,sentenceStart));
  const breaks=await expectTurnsAtEachBreak(page,room,interval,next,sentence,Infinity,"hyphenated");
  // One turn, inside the word's time: after its start and before the next word's, at its share of the word.
  expect(breaks).toHaveLength(1);
  expect(breaks[0]!.word).toBe(word);
  expect(breaks[0]!.character).toBeGreaterThan(0);
  expect(breaks[0]!.time).toBeGreaterThan(timed.start+.1);
  expect(breaks[0]!.time).toBeLessThan(timed.end-.1);
 });
});

// The layout's width (the prepared text's and its columns') each time the reader measures where the narrated sentence
// breaks (#588), kept through the reader's own timing hook (#509): a measurement read while the layout is changing
// breaks the sentence elsewhere than it is drawn.
async function recordMeasuredFrames(page:Page){
 await page.evaluate(()=>{
  // The layout is the band's width and the width of a column in it.
  const widths=()=>[...document.querySelectorAll<HTMLElement>(".inline-reader .reader-viewport .prepared-text")].map(frame=>`${frame.getBoundingClientRect().width}${frame.style.columnWidth}`).join(",");
  const measured:string[]=[];
  (window as any).__frameWidths=widths;
  (window as any).__measuredFrames=measured;
  (window as any).__sonderBreakTimings=new Proxy([] as number[],{get:(target,key)=>key==="push"?(...values:number[])=>{measured.push(widths());return target.push(...values);}:Reflect.get(target,key)});
 });
}
// The reader's last measurement read the text as it is laid out now.
async function expectMeasuredAsLaidOut(page:Page){
 await expect.poll(()=>page.evaluate(()=>{
  const measured=(window as any).__measuredFrames as string[],now=(window as any).__frameWidths() as string;
  return measured.length?`${measured.at(-1)} of ${now}`:`none of ${now}`;
 }),{timeout:READER_WAIT_MS.followHighlight}).toMatch(/^(.+) of \1$/);
}
/** The sentence over three pages followed from its start at the text size `size`, and its first break's word. */
async function withLaidOut(page:Page,name:string,size:number,run:(at:{room:Locator;interval:any;next:any;sentence:string;before:number|null;movedFrom:(previous:number|null|undefined)=>Promise<boolean>})=>Promise<void>){
 const {book,chapter,text}=await turnBook(page,`${name} ${test.info().repeatEachIndex} ${randomUUID()}`);
 const intervals=chapter(0),at=intervals.findIndex((i:any)=>text(i)===longSentence(45));
 const interval=intervals[at],next=intervals[at+1],sentence=text(interval);
 await withReader(page,{mode:"paginated",font:"serif",size},async()=>{
  const room=await followAt(page,book,interval,sentence);
  // The first break's word, null while the text is being laid out anew.
  const firstBreak=async()=>{const layout=await layoutOf(room,sentence);return layout?breaksOf(layout.words,interval)[0]?.word??null:null;};
  const movedFrom=async(previous:number|null|undefined)=>{const now=await firstBreak();return now!==null&&now!==previous;};
  await run({room,interval,next,sentence,before:await firstBreak(),movedFrom});
 });
}
test("after a change of text size the turn comes at the new break",async({page})=>{
 await withLaidOut(page,"New text size",18,async({room,interval,next,sentence,before,movedFrom})=>{
  // A larger text size, set in the reader's options while it follows the sentence's start.
  const topbar=room.locator(".reader-topbar");
  // A tap on the head shows the controls (#932).
  if(!await topbar.isVisible())await tapHead(page,room);
  // From Appearance docked under the text (#588).
  await recordMeasuredFrames(page);
  await openAppearance(page,room);
  await setStepper(room,"Size",26);
  await closeAppearance(room);
  await expect.poll(()=>movedFrom(before),{timeout:READER_WAIT_MS.followHighlight}).toBe(true);
  // Still following, on the page of the word being narrated: the sentence's start.
  await settledLayout(room,sentence,interval);
  await expectMeasuredAsLaidOut(page);
  await expect(back(room)).toBeDisabled();
  const larger=await expectTurnsAtEachBreak(page,room,interval,next,sentence,2,"text-size-26");
  expect(larger[0]!.word).not.toBe(before);
 });
});

test("after a resize the turn comes at the new break",async({page})=>{
 await withLaidOut(page,"New window",26,async({room,interval,next,sentence,before,movedFrom})=>{
  await recordMeasuredFrames(page);
  // A resize (a narrower and shorter window, as a rotation or a split screen gives) moves the breaks.
  await page.setViewportSize({width:340,height:700});
  await expect.poll(()=>movedFrom(before),{timeout:READER_WAIT_MS.followHighlight}).toBe(true);
  await settledLayout(room,sentence,interval);
  await expectMeasuredAsLaidOut(page);
  await expect(back(room)).toBeDisabled();
  const resized=await expectTurnsAtEachBreak(page,room,interval,next,sentence,2,"resized-340x700");
  expect(resized[0]!.word).not.toBe(before);
 });
});

type Spread={interval:any;next:any;sentence:string};
/**
 * At 1920 by 1080, where the text area beside the contents has room for two pages of the measure and Read shows them
 * (#762): the first sentence that `fits`, searched at one text size after the other, then `run` with the reader at that
 * size. The prepared text keeps these short paragraphs whole on a page (a picture stands in its line there, and no
 * paragraph is left with one line at a page's foot or head), so the sentences of every chapter are searched. Where that
 * leaves no such sentence the next text size is tried: another size, other breaks.
 */
async function onSpread(page:Page,name:string,what:string,fits:(words:LaidWord[],breaks:ReturnType<typeof breaksOf>,column:(word:LaidWord)=>number)=>boolean,run:(book:any,found:Spread)=>Promise<void>){
 await page.setViewportSize({width:1920,height:1080});
 // The chapter with pictures: its tall pictures spread it over many pairs of pages.
 const {book,chapter,text}=await turnBook(page,`${name} ${test.info().repeatEachIndex} ${randomUUID()}`);
 const intervals=[...chapter(0),...chapter(1),...chapter(2)];
 let done=false;
 for(const size of [19,21,17,23,25])if(!done)await withReader(page,{mode:"paginated",font:"serif",size},async()=>{
  const room=await openAt(page,book,intervals[0],intervals[0].start+.01);
  // Wide enough to lay out two pages side by side: one turn moves both (the page step is the pair).
  expect(await room.locator(".reader-viewport").evaluate(host=>host.clientWidth)).toBeGreaterThanOrEqual(800);
  await expect(room.locator(".reader-viewport")).toHaveAttribute("data-pages","2");
  // and it does: each column (a page) is at most half the viewport (each part is a run of columns of its own).
  expect(await room.locator(".reader-viewport").evaluate(host=>{
   const body=host.querySelector(".prepared-part");
   return body?parseFloat(getComputedStyle(body).columnWidth)/host.clientWidth:1;
  })).toBeLessThanOrEqual(.5);
  // The layout once it holds still: the pictures arrive after the text and move the sentences behind them.
  let layouts:(Layout|null)[]=[],last="";
  await expect.poll(async()=>{
   layouts=await layoutsOf(room,intervals.map(text));
   const key=JSON.stringify(layouts.map(layout=>layout&&[layout.words[0]!.x,layout.words.at(-1)!.x,layout.pictures.map(picture=>picture.page)]));
   const still=key===last;last=key;
   return still;
  },{timeout:READER_WAIT_MS.followHighlight,intervals:[500]}).toBe(true);
  for(const [at,interval] of intervals.entries()){
   if(at<1||at>=intervals.length-1)continue;
   const sentence=text(interval),layout=layouts[at];
   // A sentence outside a paragraph (a chapter's heading) is none of those looked for.
   if(!layout)continue;
   const half=layout.step/2;
   if(!fits(layout.words,breaksOf(layout.words,interval),word=>Math.floor(word.x/half)))continue;
   done=true;
   console.log(`[spread] ${what}: text size ${size}, sentence ${at}`);
   await run(book,{interval,next:intervals[at+1],sentence});
   return;
  }
  console.log(`[spread] ${what}: none at text size ${size}`);
 });
 expect(done,what).toBe(true);
}
test("at desktop width with two pages side by side nothing turns inside a sentence across the two pages of a pair",async({page},testInfo)=>{
 test.skip(!!testInfo.project.use.isMobile,"a desktop window");
 await onSpread(page,"Two pages across","a sentence across the two pages of a pair",
  (words,breaks,column)=>!breaks.length&&column(words[0]!)%2===0&&column(words.at(-1)!)===column(words[0]!)+1,
  async(book,{interval,sentence})=>{
   // Both parts are on the screen at once, and nothing turns while the narration reads its second part.
   const room=await followAt(page,book,interval,sentence);
   const all=async()=>(await layoutOf(room,sentence))!.words.every(word=>word.shown);
   expect(await all()).toBe(true);
   await narrateAt(page,interval.end-.05);
   await expectStays(page,all);
  });
});

test("at desktop width with two pages side by side the turn comes when the narration leaves the second page, and Back to narration shows that pair",async({page},testInfo)=>{
 test.skip(!!testInfo.project.use.isMobile,"a desktop window");
 await onSpread(page,"Two pages left","a sentence that leaves the second page of a pair",
  (words,breaks,column)=>breaks.length===1&&breaks[0]!.character===0&&column(words[breaks[0]!.word-1]!)%2===1,
  async(book,{interval,next,sentence})=>{
   // The turn comes when the narration reaches its first word on the next pair, not before.
   const room=await followAt(page,book,interval,sentence);
   const breaks=await expectTurnsAtEachBreak(page,room,interval,next,sentence,Infinity,"two-pages");
   expect(breaks).toHaveLength(1);
   // Back to narration across the spread (#762): a pair turned back by hand, then Back to narration shows the pair that
   // holds the narrated word again.
   await room.getByRole("button",{name:"Previous page",exact:true}).click();
   await expect(back(room)).toBeEnabled();
   await expect.poll(()=>placeShown(room,sentence,breaks[0]!)).toBe(false);
   await back(room).click();
   await expect.poll(()=>placeShown(room,sentence,breaks[0]!),{timeout:READER_WAIT_MS.followHighlight}).toBe(true);
   await expect(back(room)).toBeDisabled();
  });
});

// The cost of following (#509): the time the reader takes to measure where each narrated sentence breaks, on the
// full-length book fixture and on the sentence over three pages, as it is and with the processor slowed six times
// (Chromium's CPU throttling). The reader keeps each measurement's time and its box lookups only when the page asks.
// On a host with more work than cores (six shards on lisa, #664) the page's thread is descheduled in the middle of a
// measurement now and then, and that sample's clock time grows by the wait: so the budgets are on the median, which
// such samples do not move, and the search itself is held by its lookups, which no load changes.
// Each measurement of the reader, kept from the start of the page; `clear` drops those of the opening.
type Cost={lookups:number;words:number};
const measuring=(page:Page)=>page.addInitScript(()=>{(window as any).__sonderBreakTimings=[];(window as any).__sonderBreakLookups=[];});
const clear=(page:Page)=>page.evaluate(()=>{(window as any).__sonderBreakTimings.length=0;(window as any).__sonderBreakLookups.length=0;});
const measurements=(page:Page)=>page.evaluate(()=>(window as any).__sonderBreakTimings.length as number);
/** The measurements since `clear`: their median, 95th percentile and longest in ms, and each one's box lookups. */
async function breakCosts(page:Page,testInfo:TestInfo,name:string){
 const times=await page.evaluate(()=>[...(window as any).__sonderBreakTimings] as number[]);
 const costs=await page.evaluate(()=>[...(window as any).__sonderBreakLookups] as Cost[]);
 expect(costs.length).toBe(times.length);
 const sorted=[...times].sort((a,b)=>a-b),at=(q:number)=>sorted[Math.min(sorted.length-1,Math.floor(q*sorted.length))]!;
 const ms={count:sorted.length,median:+at(.5).toFixed(2),p95:+at(.95).toFixed(2),max:+sorted.at(-1)!.toFixed(2)};
 const most=costs.reduce((top,cost)=>cost.lookups>top.lookups?cost:top,{lookups:0,words:0});
 console.log(`break measurement, ${name}: ${JSON.stringify({ms,most})}`);
 await testInfo.attach("break-timings.json",{body:JSON.stringify({name,ms,most},null,1),contentType:"application/json"});
 return {times,costs,median:ms.median};
}
const slowed=async(page:Page,rate:number)=>{await(await page.context().newCDPSession(page)).send("Emulation.setCPUThrottlingRate",{rate});};
const speed=(rate:number)=>rate===1?"as it is":`with the processor slowed ${rate} times`;
// Nothing a reader notices: well under one frame as it is, and under a few frames on a processor slowed six times.
for(const [rate,budget] of [[1,16],[6,50]] as const)
 test(`finding the break of a sentence of a full-length chapter takes a few milliseconds, ${speed(rate)}`,{tag:"@own-throttle"},async({page},testInfo)=>{
  test.skip(testInfo.project.name!=="chromium","CPU throttling is a Chromium DevTools feature");
  await measuring(page);
  const long=await longBook(page,`Break cost ${testInfo.repeatEachIndex} ${randomUUID()}`);
  await withReader(page,{mode:"paginated",font:"serif"},async()=>{
   const room=await openAt(page,long.book,long.intervals[0],long.intervals[0].start+.05);
   await slowed(page,rate);
   await clear(page);
   // Sentence after sentence of chapter 1, as the narration reaches each: twenty of them.
   for(const interval of long.intervals.slice(1,21)){
    const measured=await measurements(page);
    await narrateAt(page,interval.start+.05);
    await expect(room).toHaveAttribute("data-current-passage",interval.paragraphId,{timeout:READER_WAIT_MS.followHighlight});
    // The reader measures once its jump to the sentence has settled, a moment after the sentence is marked: the next
    // sentence is narrated when this one was measured, so each of the twenty is.
    await expect.poll(()=>measurements(page),{timeout:READER_WAIT_MS.followHighlight}).toBeGreaterThan(measured);
   }
   const {times,costs,median}=await breakCosts(page,testInfo,`full-length chapter, ${speed(rate)}`);
   await slowed(page,1);
   expect(times.length).toBeGreaterThanOrEqual(20);
   // A search, not a walk over the words: a few lookups per break, far fewer than the sentence's words.
   for(const cost of costs)expect(cost.lookups,`lookups ${cost.lookups} for ${cost.words} words`).toBeLessThanOrEqual(4*Math.ceil(Math.log2(cost.words+1))+4);
   expect(median).toBeLessThan(budget);
  });
 });
// The sentence over three pages (503 words) costs its 38 box lookups at Chromium's price for a character in so long a
// text node, measured at 15 to 26 ms as it is and 130 to 140 ms slowed six times on a host with more work than cores:
// under a few frames, and a walk over its words (thirteen times the lookups) is far past either ceiling.
for(const [rate,budget] of [[1,50],[6,250]] as const)
 test(`finding the breaks of a sentence over three pages takes a few lookups, ${speed(rate)}`,{tag:"@own-throttle"},async({page},testInfo)=>{
  test.skip(testInfo.project.name!=="chromium","CPU throttling is a Chromium DevTools feature");
  await measuring(page);
  const turns=await turnBook(page,`Break cost turns ${testInfo.repeatEachIndex} ${randomUUID()}`);
  await withReader(page,{mode:"paginated",font:"serif"},async()=>{
   // Followed from its start through each turn.
   const interval=turns.chapter(0).find((i:any)=>turns.text(i)===longSentence(45)),sentence=turns.text(interval);
   const room=await openAt(page,turns.book,interval,interval.start+.01);
   const breaks=breaksOf((await layoutOf(room,sentence))!.words,interval);
   await slowed(page,rate);
   await clear(page);
   for(const item of breaks){
    await narrateAt(page,item.time+.02);
    await expect.poll(()=>placeShown(room,sentence,item),{timeout:READER_WAIT_MS.followHighlight}).toBe(true);
   }
   await expect.poll(()=>measurements(page)).toBeGreaterThanOrEqual(breaks.length);
   const {costs,median}=await breakCosts(page,testInfo,`sentence over three pages, ${speed(rate)}`);
   await slowed(page,1);
   for(const cost of costs)expect(cost.lookups*4,`lookups ${cost.lookups} for ${cost.words} words`).toBeLessThan(cost.words);
   expect(median).toBeLessThan(budget);
  });
 });

test("after each turn the break is measured again: a picture that grows on the page now shown moves the next turn",async({page},testInfo)=>{
 const {book,chapter,text}=await turnBook(page,`Measured again ${testInfo.repeatEachIndex} ${randomUUID()}`);
 const intervals=chapter(0),at=intervals.findIndex((i:any)=>text(i)===longSentence(45));
 const interval=intervals[at],next=intervals[at+1],sentence=text(interval);
 await withReader(page,{mode:"paginated",font:"serif"},async()=>{
  const room=await followAt(page,book,interval,sentence);
  // Measured as the sentence began.
  const before=breaksOf((await layoutOf(room,sentence))!.words,interval);
  expect(before.length).toBeGreaterThanOrEqual(2);
  // Then a picture grows inside the sentence's second part (one that loads late): a tall box between two of the
  // words on the second page, which pushes the end of that page onto the third. The first page does not change.
  const grown=Math.floor((before[0]!.word+before[1]!.word)/2);
  await room.locator(".reader-viewport").evaluate((host,{sentence,word})=>{
   for(const frame of (window as any).__readerFrames(host)){
    const doc=frame.contentDocument;if(!doc?.body)continue;
    const walker=doc.createTreeWalker(doc.body,NodeFilter.SHOW_TEXT);
    for(let node=walker.nextNode() as Text|null;node;node=walker.nextNode() as Text|null){
     const at=node.data.indexOf(sentence);if(at<0)continue;
     const offset=at+[...sentence.matchAll(/\S+/g)][word]!.index!;
     const box=doc.createElement("span");
     box.style.cssText=`display:inline-block;width:2px;height:${Math.round(host.clientHeight*.6)}px`;
     node.splitText(offset).before(box);
     return;
    }
   }
   throw new Error("sentence not found");
  },{sentence,word:grown});
  let after:ReturnType<typeof breaksOf>=[];
  await expect.poll(async()=>{after=breaksOf((await layoutOf(room,sentence))!.words,interval);return after[1]?.word??0;}).toBeLessThan(before[1]!.word);
  expect(after[0]).toEqual(before[0]);
  // The first turn, at the break measured when the sentence began; then the second at the break as drawn after the
  // turn, earlier than the one measured at the start.
  await narrateAt(page,after[0]!.time+.02);
  await expectShowing(room,sentence,[sentenceStart,...after],1);
  expect(after[1]!.time+.02).toBeLessThan(before[1]!.time);
  await narrateAt(page,after[1]!.time+.02);
  await expectShowing(room,sentence,[sentenceStart,...after],2);
  expect(after[1]!.time).toBeLessThan(next.start);
  await expect(back(room)).toBeDisabled();
 });
});

test("a follow jump that a newer one replaces while it is in flight is no failure: the reader shows the sentence",async({page},testInfo)=>{
 const {book,chapter,text}=await turnBook(page,`Replaced jumps ${testInfo.repeatEachIndex} ${randomUUID()}`);
 const first=chapter(0)[0],target=chapter(1)[4];
 await withReader(page,{mode:"paginated",font:"serif"},async()=>{
  const room=await openAt(page,book,first,first.start+.01);
  // The narration moves to a sentence of the next chapter, and while its section opens the fonts report loading
  // done again and again (each lays the text out anew and follows the sentence again, replacing the jump in flight).
  await page.evaluate(()=>{
   let count=0;
   const timer=setInterval(()=>{document.fonts.dispatchEvent(new Event("loadingdone"));if(++count>=10)clearInterval(timer);},40);
  });
  await narrateAt(page,target.start+.01);
  await expect(room).toHaveAttribute("data-current-passage",target.paragraphId,{timeout:READER_WAIT_MS.followHighlight});
  await page.waitForTimeout(1500);
  await expect(room.getByText("Could not display the current passage",{exact:false})).toHaveCount(0);
  await expect.poll(()=>placeShown(room,text(target),sentenceStart),{timeout:READER_WAIT_MS.followHighlight}).toBe(true);
  await expect.poll(()=>highlightShown(room),{timeout:READER_WAIT_MS.followHighlight}).toBe(true);
  await expect(back(room)).toBeDisabled();
 });
});
