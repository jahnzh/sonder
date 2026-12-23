import { test, expect, type Page, type TestInfo } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { READER_WAIT_MS } from "./timing";
import { longSentence } from "../page-turn-fixture";
import { installReaderFrames } from "./reader-frames";
import { installPageTurns, longBook, withReader, openAt, narrateAt, turnBook, layoutOf, breaksOf, placeShown } from "./page-turn-books";
// What following costs inside a narrated sentence (reader-page-turn.spec.ts), measured in Chromium.
test.use({serviceWorkers:"block"});
installReaderFrames(test);
installPageTurns(test);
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
