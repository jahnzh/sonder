// The books and measures of the page-turn specs (reader-page-turn, reader-page-turn-layout, reader-page-turn-cost).
import { test, expect, type Page, type Locator, type test as base } from "@playwright/test";
import { mkdirSync, readFileSync } from "node:fs";
import { longBookFixture } from "../long-book-fixture";
import { interpolateWordTimes } from "../../src/word-timing";
import { READER_WAIT_MS, timedWait } from "./timing";
import { highlightShown } from "./reader-view";
import { pageTurnFixture, PACED_CHARACTERS_PER_SECOND } from "../page-turn-fixture";
import { openRead } from "./now-playing";
const imported:string[]=[];
/** The narration's audio within the tests' reach, the opt-in slow processor, and the library as it was after each test. */
export function installPageTurns(test:Pick<typeof base,"beforeEach"|"afterEach">){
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
}
// A book of full-length chapters (#428): 3 chapters of 600 sentences (only chapter 1 is read here, and the
// prepared text's first part holds chapters 1 and 2, so more of them add only the time to prepare them), in paragraphs of six; one narration file whose
// map covers the first 150 sentences of chapter 1 (0–300 s, 2 s each). At 390 by 844 with the bundled Literata a
// page holds about a dozen of its sentences, so sentences of chapter 1 cross pages: the test finds the first one
// whose break falls inside it (not on its first or last two words) by reading the word boxes the reader rendered.
export async function longBook(page:Page,title:string){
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
export async function withReader(page:Page,reader:object,run:()=>Promise<void>){
 const appearance=await(await page.request.get("/api/appearance")).json();
 await page.request.put("/api/appearance",{data:{...appearance,reader:{...appearance.reader,...reader}}});
 try{await run();}finally{await page.request.put("/api/appearance",{data:appearance});}
}
// The player paused at `position` on `interval`, then the inline reader opened from the home page; it follows that sentence.
export async function openAt(page:Page,book:any,interval:any,position:number){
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
export async function narrateAt(page:Page,position:number){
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
export async function wordState(room:Locator,sentence:string,word:number){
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
export const shown=async(room:Locator,sentence:string,word:number)=>(await wordState(room,sentence,word))?.shown??false;
/** The open reader follows `interval`, narrated from `after` seconds past its start: the sentence is on the page shown. */
export async function followIn(page:Page,room:Locator,interval:any,sentence:string,after:number){
 await narrateAt(page,interval.start+after);
 await expect(room).toHaveAttribute("data-current-passage",interval.paragraphId,{timeout:READER_WAIT_MS.followHighlight});
 await expect.poll(()=>highlightShown(room),{timeout:READER_WAIT_MS.followHighlight}).toBe(true);
 // By its layout: a sentence with a picture in it is in more than one text node.
 await expect.poll(()=>placeShown(room,sentence,sentenceStart),{timeout:READER_WAIT_MS.followHighlight}).toBe(true);
}
// The first mapped sentence of chapter 1 (after the first few) that crosses a page, with its break inside it,
// starting on page `fromPage` of the chapter or later.
export async function crossingSentence(room:Locator,intervals:any[],text:(interval:any)=>string,fromPage=0){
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
export const expectStays=async(page:Page,check:()=>Promise<boolean>)=>{
 // Nothing should change: sampled for a second and a half.
 for(let i=0;i<6;i++){expect(await check()).toBe(true);await page.waitForTimeout(250);}
};

// #509: the turn inside a sentence beyond one plain break. The page-turn fixture (tests/page-turn-fixture.ts) holds a
// sentence over three pages, sentences that are mostly one long hyphenated word and sentences with a picture between
// their halves; its chapters are narrated at reading pace, so each word has a time of its own.
export async function turnBook(page:Page,title:string){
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
export type Box={left:number;right:number;top:number;bottom:number};
export type LaidWord={text:string;page:number;x:number;shown:boolean;highlighted:boolean;split:{at:number;page:number;shown:boolean}|null};
// Every word of `sentence` as drawn now: its page (the left edge of its first character's box over the page step, the
// reader's own measure), whether it is on the page shown and highlighted, and for a word hyphenated across a page the
// first of its characters on the later page. Also the page of each picture in the sentence's paragraph, with the
// number of the sentence's words before it. Read character by character, not with the reader's search.
export type Layout={words:LaidWord[];pictures:{page:number;before:number;shown:boolean}[];step:number};
export const layoutOf=async(room:Locator,sentence:string)=>(await layoutsOf(room,[sentence]))[0]!;
/** The layouts of several sentences, from one walk over the text: null for a sentence that is in no paragraph. */
export async function layoutsOf(room:Locator,sentences:string[]){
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
     const characterRect=(k:number)=>rectOf(chars[at+m.index!+k]!);
     const first=characterRect(0),page=pageOf(first);
     // Text runs forward through the columns, so a word whose last character is on its first one's page is not split;
     // only a split one is read character by character (each box read is slow in WebKit, #908).
     let later=-1;
     if(m[0].length>1&&pageOf(characterRect(m[0].length-1))>page){later=1;while(pageOf(characterRect(later))<=page)later++;}
     const rest=later<0?null:characterRect(later);
     return {
      text:m[0],page,x:first.left+scroll,
      shown:overlap(onScreen(first),bounds),
      highlighted:marks.some(mark=>overlap(onScreen(first),mark)),
      split:rest?{at:later,page:pageOf(rest),shown:overlap(onScreen(rest),bounds)}:null,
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
export function breaksOf(words:LaidWord[],interval:{start:number;end:number}){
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
export async function placesShown(room:Locator,sentence:string,places:{word:number;character:number}[]){
 const words=(await layoutOf(room,sentence))?.words;
 return places.map(place=>{const word=words?.[place.word];return !!word&&(place.character?word.split?.shown??false:word.shown);});
}
export const placeShown=async(room:Locator,sentence:string,place:{word:number;character:number})=>(await placesShown(room,sentence,[place]))[0]!;
// Waits until a new layout holds still: the sentence's breaks the same for a second, and its start on the page shown.
export async function settledLayout(room:Locator,sentence:string,interval:any){
 let last="";
 await expect.poll(async()=>{
  const layout=await layoutOf(room,sentence);
  const key=layout?`${JSON.stringify(breaksOf(layout.words,interval).map(item=>[item.word,item.character]))}:${layout.words[0]!.shown}`:"";
  const still=!!layout&&key===last&&layout.words[0]!.shown;
  last=key;
  return still;
 },{timeout:READER_WAIT_MS.followHighlight,intervals:[1000]}).toBe(true);
}
export const sentenceStart={word:0,character:0};
// The page shown is the one that holds `place`, and no other part of the sentence: checked for each break.
export async function expectShowing(room:Locator,sentence:string,parts:{word:number;character:number}[],at:number){
 let shown:boolean[]=[];
 await expect.poll(async()=>{shown=await placesShown(room,sentence,parts);return shown[at];},{timeout:READER_WAIT_MS.followHighlight}).toBe(true);
 expect(shown,`only part ${at} is shown`).toEqual(parts.map((_,index)=>index===at));
}
// Screenshots of the turns for the pull request, when SONDER_SHOTS_DIR names a folder (#509).
export const SHOTS=process.env.SONDER_SHOTS_DIR;
export async function shot(page:Page,name:string){
 if(!SHOTS)return;
 mkdirSync(SHOTS,{recursive:true});
 await page.screenshot({path:`${SHOTS}/${name}-${test.info().project.name}.png`});
}
// Opens the reader on `interval`, paused just after its start: the page that holds its first word.
export async function followAt(page:Page,book:any,interval:any,sentence:string){
 const room=await openAt(page,book,interval,interval.start+.01);
 expect(await placeShown(room,sentence,sentenceStart)).toBe(true);
 return room;
}
// Back to narration is in the foot's row, which shows with the controls (#587); its state is read while it is hidden.
export const back=(room:Locator)=>room.getByRole("button",{name:"Back to narration",exact:true,includeHidden:true});
// Turns at each break of the sentence as laid out now, from its start: just before each break's time the page
// stays, just after it the page that holds the break is shown, and no turn waits for the next sentence.
export async function expectTurnsAtEachBreak(page:Page,room:Locator,interval:any,next:any,sentence:string,most=Infinity,shots=""){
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
