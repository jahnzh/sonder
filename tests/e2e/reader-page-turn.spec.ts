// @projects firefox, webkit-iphone-page-turn, webkit-iphone-now-playing
import { test, expect, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { interpolateWordTimes } from "../../src/word-timing";
import { READER_WAIT_MS } from "./timing";
import { highlightShown } from "./reader-view";
import { showControls } from "./reader-bands";
import { longSentence } from "../page-turn-fixture";
import { installReaderFrames } from "./reader-frames";
import { installPageTurns, longBook, withReader, openAt, narrateAt, wordState, shown, followIn, crossingSentence, expectStays, turnBook, layoutOf, placeShown, sentenceStart, expectShowing, followAt, back, expectTurnsAtEachBreak } from "./page-turn-books";
// The page turns inside a sentence that crosses a page (#508, spec #503): in Page mode, when the narration's
// reported position reaches the first word on the next page. The narration's position is set on the player's
// audio element without playing it (headless Firefox plays no audio in this suite).
test.use({serviceWorkers:"block"});
installReaderFrames(test);
installPageTurns(test);
// WebKit opens the reader in 10 to 26 s on the ARM test host (#908).
test.beforeEach(({browserName})=>{if(browserName==="webkit")test.setTimeout(120_000);});
test("in Page mode the page turns inside a crossing sentence when the narration reaches its first word on the next page",async({page},testInfo)=>{
 const {book,intervals,text}=await longBook(page,`Page turn ${testInfo.repeatEachIndex} ${randomUUID()}`);
 await withReader(page,{mode:"paginated",font:"serif"},async()=>{
  // Opened on the first sentence to find the crossing one; then narrated from that one's start.
  const room=await openAt(page,book,intervals[0],intervals[0].start+.05);
  const crossing=await crossingSentence(room,intervals,text);
  const {interval,next,sentence,breakWord,breakTime}=crossing;
  expect(breakTime-interval.start).toBeGreaterThan(.3);
  expect(interval.end-breakTime).toBeGreaterThan(.3);
  await followIn(page,room,interval,sentence,.05);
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
  const room=await openAt(page,book,intervals[0],intervals[0].start+.05);
  const {interval,next,sentence,breakWord,breakTime}=await crossingSentence(room,intervals,text);
  await followIn(page,room,interval,sentence,.05);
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

test("a sentence over three pages turns at each page's end, and a jump back over both breaks shows its first page",async({page},testInfo)=>{
 test.setTimeout(Math.max(60_000,test.info().timeout));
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
