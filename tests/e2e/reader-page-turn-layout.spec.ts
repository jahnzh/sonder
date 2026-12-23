// @projects firefox, webkit-iphone-page-turn, webkit-iphone-now-playing
import { test, expect, type Page, type Locator } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { READER_WAIT_MS } from "./timing";
import { highlightShown } from "./reader-view";
import { longSentence } from "../page-turn-fixture";
import { closeAppearance, openAppearance, setStepper } from "./reader-appearance";
import { installReaderFrames } from "./reader-frames";
import { tapHead } from "./reader-controls";
import { installPageTurns, withReader, openAt, narrateAt, shown, followIn, expectStays, turnBook, type LaidWord, type Layout, layoutOf, layoutsOf, breaksOf, placeShown, settledLayout, sentenceStart, expectShowing, followAt, back, expectTurnsAtEachBreak } from "./page-turn-books";
// The page turns inside a narrated sentence (reader-page-turn.spec.ts) where the layout is another one: after a change of
// text size or window, with two pages side by side, and when a picture grows or a newer jump comes in between.
test.use({serviceWorkers:"block"});
installReaderFrames(test);
installPageTurns(test);
// WebKit opens the reader in 10 to 26 s on the ARM test host (#908).
test.beforeEach(({browserName})=>{if(browserName==="webkit")test.setTimeout(120_000);});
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
 test.setTimeout(Math.max(60_000,test.info().timeout));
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
 * size, following the sentence from its start (in the same reader: one opened anew may still be laying the text out).
 * The prepared text keeps these short paragraphs whole on a page (a picture stands in its line there, and no
 * paragraph is left with one line at a page's foot or head), so the sentences of every chapter are searched. Where
 * that leaves no such sentence the next text size is tried: another size, other breaks.
 */
async function onSpread(page:Page,name:string,what:string,fits:(words:LaidWord[],breaks:ReturnType<typeof breaksOf>,column:(word:LaidWord)=>number)=>boolean,run:(room:Locator,found:Spread)=>Promise<void>){
 await page.setViewportSize({width:1920,height:1080});
 // The chapter with pictures: its tall pictures spread it over many pairs of pages.
 const {book,chapter,text}=await turnBook(page,`${name} ${test.info().repeatEachIndex} ${randomUUID()}`);
 const intervals=[...chapter(0),...chapter(1),...chapter(2)];
 let done=false;
 for(const size of [19,23,21,17,25])if(!done)await withReader(page,{mode:"paginated",font:"serif",size},async()=>{
  const room=await openAt(page,book,intervals[0],intervals[0].start+.01);
  // Wide enough to lay out two pages side by side: one turn moves both (the page step is the pair).
  expect(await room.locator(".reader-viewport").evaluate(host=>host.clientWidth)).toBeGreaterThanOrEqual(800);
  await expect(room.locator(".reader-viewport")).toHaveAttribute("data-pages","2");
  // and it does: each column (a page) is at most half the viewport (each part is a run of columns of its own).
  expect(await room.locator(".reader-viewport").evaluate(host=>{
   const body=host.querySelector(".prepared-part");
   return body?parseFloat(getComputedStyle(body).columnWidth)/host.clientWidth:1;
  })).toBeLessThanOrEqual(.5);
  // The layout once it holds still: the pictures arrive after the text and move the sentences behind them. Those off the
  // page load only when the reader comes near (loading="lazy"), which would move the sentence found: loaded here first.
  let layouts:(Layout|null)[]=[],last="";
  await expect.poll(async()=>{
   if(!await room.locator(".reader-viewport").evaluate(host=>[...host.querySelectorAll("img")].map(img=>{img.loading="eager";return img.complete&&img.naturalWidth>0;}).every(Boolean)))return false;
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
   await followIn(page,room,interval,sentence,.01);
   await run(room,{interval,next:intervals[at+1],sentence});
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
  async(room,{interval,sentence})=>{
   // Both parts are on the screen at once, and nothing turns while the narration reads its second part.
   const all=async()=>(await layoutOf(room,sentence))!.words.every(word=>word.shown);
   expect(await all()).toBe(true);
   await narrateAt(page,interval.end-.05);
   await expectStays(page,all);
  });
});

test("at desktop width with two pages side by side the turn comes when the narration leaves the second page, and Back to narration shows that pair",async({page},testInfo)=>{
 test.setTimeout(Math.max(60_000,test.info().timeout));
 test.skip(!!testInfo.project.use.isMobile,"a desktop window");
 await onSpread(page,"Two pages left","a sentence that leaves the second page of a pair",
  (words,breaks,column)=>breaks.length===1&&breaks[0]!.character===0&&column(words[breaks[0]!.word-1]!)%2===1,
  async(room,{interval,next,sentence})=>{
   // The turn comes when the narration reaches its first word on the next pair, not before.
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
