// @projects firefox, mobile-chrome, mobile-firefox, mobile-safari, mobile-iphone-slice13, webkit-iphone-now-playing, mobile-iphone-slice14
import {test,expect,type Page} from "@playwright/test";
import {readFileSync} from "node:fs";
import {randomUUID} from "node:crypto";
import {readerFixture} from "../reader-fixture";
import {skipOnMobile} from "./mobile";
import {highlightShown,bookText,textFrame} from "./reader-view";
import {openRead,nowPlaying} from "./now-playing";
import { playFromLibrary } from "./library-play";
import { gotoRead } from "./read-face";
import { doubleTap, tapHead } from "./reader-controls";
test.afterEach(async({page})=>{await page.unrouteAll({behavior:"wait"});});
// The tests route the reader's answers (a refused map, a restarting server): once a service worker controls the page,
// WebKit's requests no longer pass page.route (#523), so it is blocked, as in the other reader specs (#596).
test.use({serviceWorkers:"block"});
// Imports a book whose title is unique to this run, so a repeat on the same server finds exactly one
// "Play <title>" button and its own EPUB; returns that title.
async function fixture(page:Page,name:string,language="en-US"){
 const title=`${name} ${randomUUID().slice(0,8)}`;
 const response=await page.request.post("/api/import",{multipart:{title,author:"Reader QA",file:{name:"Narration.mp3",mimeType:"audio/mpeg",buffer:readFileSync("server/demo/alice-01.mp3")}}});
 expect(response.ok()).toBe(true);
 const id=(await response.json()).id;
 const book=(await(await page.request.get("/api/books")).json()).find((b:any)=>b.id===id);
 const uploaded=await page.request.post(`/api/ebooks/import?workId=${book.workId}`,{multipart:{file:{name:"Companion.epub",mimeType:"application/epub+zip",buffer:await readerFixture({language,title})}}});
 expect(uploaded.ok()).toBe(true);const ebook=(await uploaded.json()).id;
 const manifest=await(await page.request.get(`/api/reader/${ebook}`)).json();
 const created=await page.request.post("/api/alignments",{data:{ebookId:ebook,recordingId:book.recordingId,pairings:manifest.sections.map((section:any)=>({section:section.index,trackId:book.tracks[0].id,start:section.index*100,duration:95}))}});
 expect(created.ok()).toBe(true);
 await expect.poll(async()=>{
   const jobs=(await(await page.request.get(`/api/alignments?ebookId=${ebook}`)).json()).jobs;
   return jobs[0]?.sectionsDone.length;
 },{timeout:15000}).toBe(manifest.sections.length);
 const jobs=(await(await page.request.get(`/api/alignments?ebookId=${ebook}`)).json()).jobs;
 const map=await(await page.request.get(`/api/alignments/${jobs[0].id}/map`)).json();
 return {book,ebook,map,manifest,title};
}
async function start(page:Page,title:string){
 await page.goto("/");
 await playFromLibrary(page, title);
 await page.locator(".player-dock").getByRole("button",{name:"Pause",exact:true}).click();
 // Now playing on its Read face (#593).
 await openRead(page);
 await expect(textFrame(page.locator(".inline-reader"))).toBeVisible();
}
// The controls show on a tap on the head (#932), not on the text.
async function showControls(page:Page,scope:string){
 const topbar=page.locator(`${scope} .reader-topbar`);
 if(await topbar.isVisible())return;
 await tapHead(page,page.locator(scope));
 await expect(topbar).toBeVisible();
}
// The player paused on `interval`, then Now playing's reader opened from a fresh load: with a map shown, the reader
// follows that sentence (`data-current-passage`; the More sheet's status line is gone, #592).
async function pauseAt(page:Page,book:any,interval:any){
 const previous=(await(await page.request.get("/api/books")).json()).find((b:any)=>b.recordingId===book.recordingId)?.progress?.updatedAt||0;
 expect((await page.request.post("/api/progress",{data:{recordingId:book.recordingId,trackId:book.tracks[0].id,position:interval.start+1,duration:book.tracks[0].duration,updatedAt:Math.max(Date.now(),previous+1)}})).ok()).toBe(true);
}
async function openReader(page:Page){
 await page.goto("/");
 // Now playing on its Read face (#593: the dock's "Open ebook reader" went).
 await openRead(page);
 const room=page.locator(".inline-reader");
 await expect(textFrame(room)).toBeVisible();
 return room;
}
/** No map shown: the recording is in the player (its seek bar is in the foot), yet the reader follows no sentence. */
async function expectNoMapShown(page:Page,room:ReturnType<Page["locator"]>){
 await showControls(page,".inline-reader");
 await expect(room.getByRole("slider",{name:/^Seek in /})).toBeVisible();
 // A cached map may still be on its way; give it time.
 await page.waitForTimeout(1500);
 await expect(room).not.toHaveAttribute("data-current-passage",/.+/);
}
async function checkTransport(page:Page,scope:string){
 const transport=page.locator(scope);
 const previous=transport.getByRole("button",{name:"Rewind 30 seconds",exact:true}),next=transport.getByRole("button",{name:"Forward 30 seconds",exact:true});
 for(const button of [previous,next]){
  const box=(await button.boundingBox())!,icon=(await button.locator("svg").boundingBox())!,label=(await button.locator("span").boundingBox())!;
  expect(box.width).toBeGreaterThanOrEqual(44);expect(box.height).toBeGreaterThanOrEqual(44);
  expect(Math.abs((label.x+label.width/2)-(icon.x+icon.width/2))).toBeLessThan(1);
  expect(Math.abs((label.y+label.height/2)-(icon.y+icon.height/2))).toBeLessThan(1);
 }
 const left=(await previous.boundingBox())!,right=(await next.boundingBox())!,play=(await transport.getByRole("button",{name:/^(Play|Pause)$/}).boundingBox())!;
 expect(Math.abs((play.x+play.width/2-left.x-left.width/2)-(right.x+right.width/2-play.x-play.width/2))).toBeLessThan(1);
}
// The Read face's head (#593): Close reader, the Listen or Read control and the reader's buttons on one line.
async function checkHeading(page:Page){
 const dialog=nowPlaying(page);
 const centre=async(l:any)=>{const b=(await l.boundingBox())!;return b.y+b.height/2;};
 const close=await centre(dialog.getByRole("button",{name:"Close reader",exact:true}));
 expect(Math.abs(await centre(dialog.getByRole("radiogroup",{name:"Listen or read",exact:true}))-close)).toBeLessThan(1);
 expect(Math.abs(await centre(dialog.getByRole("button",{name:"Search this book",exact:true}))-close)).toBeLessThan(1);
}
// #932: the head shows the controls and the text's middle does not; a long press is left free; a double tap listens.
test("a tap on the head shows the controls, one on the text does not, a long press listens from nowhere and a double tap listens from that sentence",async({page})=>{
 const {ebook,map,manifest,title}=await fixture(page,"Integrated narration");
 await start(page,title);
 const before=(await(await page.request.get(`/api/reader/${ebook}`)).json()).checkpoint;
 const room=page.locator(".inline-reader");
 await expect(room.locator(".reader-topbar")).toBeHidden();
 // The player bar stays visible while reading.
 await expect(room.getByRole("button",{name:"Play narration",exact:true})).toBeVisible();
 await expect(room.getByRole("slider",{name:/^Seek in /})).toBeHidden();
 // A tap in the middle of the text shows nothing.
 await textFrame(room).waitFor();
 const band=(await room.locator(".reader-viewport").boundingBox())!;
 await page.mouse.click(band.x+band.width/2,band.y+band.height/2);
 await page.waitForTimeout(400);
 await expect(room).toHaveAttribute("data-controls-visible","false");
 await showControls(page,".inline-reader");
 await expect(room.getByRole("slider",{name:/^Seek in /})).toBeVisible();
 await checkHeading(page);
 const text=bookText(page,".inline-reader").locator("p").nth(1);
 await text.waitFor();
 const box=(await text.boundingBox())!;
 const at={x:box.x+Math.min(box.width/2,80),y:box.y+Math.min(box.height/2,10)};
 const toast=room.getByRole("status").filter({hasText:"Listening from here"});
 // A long press no longer listens from here: it is kept for word lookup (#936).
 await page.mouse.move(at.x,at.y);
 await page.mouse.down(); await page.waitForTimeout(650); await page.mouse.up();
 await page.waitForTimeout(300);
 await expect(toast).toHaveCount(0);
 await expect(room.getByRole("button",{name:"Pause narration",exact:true})).toHaveCount(0);
 // Lookup docks over the foot on a phone. Close it before checking the Undo notice there.
 const lookup=room.locator(".reader-lookup");
 await lookup.getByRole("button",{name:"Close",exact:true}).click();
 await expect(lookup).toHaveCount(0);
 // A double tap plays the narration from that sentence, with Undo.
 await doubleTap(page,at.x,at.y);
 await expect(toast).toBeVisible();
 await expect(room.getByRole("button",{name:"Pause narration",exact:true})).toBeVisible();
 // Undo is the foot's message action (#591).
 await room.locator(".reader-message").getByRole("button",{name:"Undo",exact:true}).click();
 await expect(toast).toBeHidden();
 expect((await(await page.request.get(`/api/reader/${ebook}`)).json()).checkpoint).toEqual(before);
 const target=map.intervals.find((interval:any)=>interval.section===1 && interval.start>105);
 await room.getByRole("button",{name:"Pause narration",exact:true}).click();
 // Page away from the narration, then scrub the narration: the page follows it again.
 const pageBox=(await room.locator(".reader-viewport").boundingBox())!;
 // A tap on the right edge turns the page away from the narrated sentence. Right after a seek the reader is still
 // landing on the narration and a tap that arrives then is taken back by it (every run in this host's Chromium,
 // #618), so the tap is repeated until the page is away; one that never turns it still fails.
 const pageAway=()=>expect(async()=>{
  await page.mouse.click(pageBox.x+pageBox.width*0.9,pageBox.y+pageBox.height/2);
  await expect(room).not.toHaveAttribute("data-current-passage",/.+/,{timeout:1500});
 }).toPass({timeout:10000});
 await pageAway();
 await showControls(page,".inline-reader");
 const slider=room.getByRole("slider",{name:/^Seek in /});
 await slider.fill(String(Math.ceil(target.start)+1));
 await expect(room).toHaveAttribute("data-current-passage",target.paragraphId);
 await expect(room.locator(".reader-player-info")).toContainText("% of book");
 // No More sheet (#592): Listen from here is the double tap above, Read from audio the foot's Back to narration.
 await showControls(page,".inline-reader");
 await expect(room.locator(".reader-topbar").getByRole("button",{name:"More",exact:true})).toHaveCount(0);
 await pageAway();
 await showControls(page,".inline-reader");
 await room.getByRole("button",{name:"Back to narration",exact:true}).click();
 await expect(room).toHaveAttribute("data-current-passage",target.paragraphId);
});
test("page controls follow the prepared narration",async({page})=>{
 const {title}=await fixture(page,"Page narration","en-GB");
 await start(page,title);
 const room=page.locator(".inline-reader");
 await expect(room.locator(".reader-topbar")).toBeHidden();
 await expect(room).toHaveAttribute("data-current-passage",/.+/);
 const player=page.getByRole("region",{name:"Player",exact:true});
 const backToNarration=player.getByRole("button",{name:"Back to narration",exact:true});
 // At rest the foot's row is hidden (#587); with the controls shown it is between Chapters and Back 30 seconds (#122).
 await expect(backToNarration).toHaveCount(0);
 await showControls(page,".inline-reader");
 await expect(backToNarration).toBeVisible();
 await expect(backToNarration).toBeDisabled();
 const order=await player.evaluate((bar)=>{
  const names=["Chapters","Back to narration","Back 30 seconds"];
  const buttons=[...bar.querySelectorAll("button")].filter((button)=>names.includes(button.getAttribute("aria-label")||""));
  return {
   dom:buttons.map((button)=>button.getAttribute("aria-label")),
   visual:[...buttons].sort((a,b)=>a.getBoundingClientRect().left-b.getBoundingClientRect().left).map((button)=>button.getAttribute("aria-label")),
  };
 });
 expect(order.dom).toEqual(["Chapters","Back to narration","Back 30 seconds"]);
 expect(order.visual).toEqual(["Chapters","Back to narration","Back 30 seconds"]);
 // A tap on the right edge turns the page away from the narration.
 const box=(await room.locator(".reader-viewport").boundingBox())!;
 await page.mouse.click(box.x+box.width*0.9,box.y+box.height/2);
 await expect(room).toHaveAttribute("data-controls-visible","false");
 await showControls(page,".inline-reader");
 await expect(backToNarration).toBeEnabled();
 await backToNarration.click();
 await expect(backToNarration).toBeDisabled();
 // On the page the reader shows: the highlight is rendered on every page of the chapter's columns.
 await expect.poll(()=>highlightShown(room)).toBe(true);
 // The narrated passage stays highlighted on the page after resizes.
 await page.setViewportSize({width:320,height:740});
 await page.setViewportSize({width:1440,height:900});
 await expect.poll(()=>highlightShown(room)).toBe(true);
 await page.setViewportSize({width:390,height:844});
 await expect(textFrame(room)).toBeVisible();
 await expect.poll(()=>highlightShown(room)).toBe(true);
 await page.setViewportSize({width:1440,height:900});
 await expect.poll(()=>highlightShown(room)).toBe(true);
 await expect(page.getByLabel("Contents sidebar")).toBeVisible();
 await expect(room.getByRole("button",{name:"Previous page",exact:true})).toBeVisible();
});

test("opening the reader restores saved audio position without starting playback",async({page})=>{
 const {book,map}=await fixture(page,"Paused reading resume","en-AU");
 const interval=map.intervals.find((i:any)=>i.section===1&&i.start>104),position=interval.start+1;
 expect((await page.request.post("/api/progress",{data:{recordingId:book.recordingId,trackId:book.tracks[0].id,position,duration:book.tracks[0].duration,updatedAt:Date.now()}})).ok()).toBe(true);
 await page.goto("/");
 await openRead(page);
 await expect(page.locator(".inline-reader")).toHaveAttribute("data-current-passage",interval.paragraphId);
 await expect(page.locator(".inline-reader").getByRole("button",{name:"Play narration",exact:true})).toBeVisible();
 const box=(await page.locator(".inline-reader .reader-viewport").boundingBox())!;
 // Against the window: the iPhone profile is 659 high, not 844 (#596).
 expect(box.height).toBeGreaterThan(page.viewportSize()!.height*.65);
 await expect(page.locator(".inline-reader .reader-viewport .sonder-follow").first()).toBeVisible();
});

test("an ebook without a map remains readable and offers sync setup", async ({page}) => {
 const uploaded=await page.request.post("/api/ebooks/import",{multipart:{file:{name:"Unmapped.epub",mimeType:"application/epub+zip",buffer:await readerFixture()}}});
 expect(uploaded.ok()).toBe(true);
 const {id}=await uploaded.json();
 await gotoRead(page, id);
 // The closed Now Playing reader stays mounted, so scope to the standalone reader.
 const reader=page.getByRole("dialog", { name: "Now playing", exact: true });
 await expect(textFrame(reader)).toBeVisible();
 await expect(bookText(page,".now-playing-screen").locator("p").first()).toBeVisible();
 // No map shown, and no narration to go back to: a book with only this ebook reads in Now playing's Read face with no
 // narration in its foot (#594, #613 part 2).
 await showControls(page,".now-playing-screen");
 await expect(reader.locator(".reader-room")).not.toHaveAttribute("data-current-passage",/.+/);
 await expect(reader.getByRole("button",{name:"Back to narration",exact:true})).toHaveCount(0);
 // Sync setup is the Book page's Reading sync row (#592), which names what is missing.
 const {workId}=await(await page.request.get(`/api/reader/${id}`)).json();
 await page.goto(`/#book/${encodeURIComponent(workId)}`);
 await expect(page.getByRole("region",{name:"Book",exact:true}).getByRole("listitem").filter({hasText:/^Reading sync/})).toHaveText(/Needs an audiobook$/);
});

test("reader keys in a gap and with modifiers leave playback and the page alone", async ({page}) => {
 skipOnMobile(true,"needs a hardware keyboard (Control/Alt/Arrow keys)");
 const {book,ebook}=await fixture(page,"Page gap","en-IE");
 // 97 s falls between the two mapped chapters (0–95 s and 100–195 s).
 expect((await page.request.post("/api/progress",{data:{recordingId:book.recordingId,trackId:book.tracks[0].id,position:97,duration:book.tracks[0].duration,updatedAt:Date.now()}})).ok()).toBe(true);
 await page.setViewportSize({width:1440,height:900});
 await gotoRead(page, ebook);
 const reader=page.getByRole("dialog", { name: "Now playing", exact: true });
 const pages=textFrame(reader);
 await expect(pages).toBeVisible();
 // The Read face makes the book ready at 97 s without playing it (#593); the sentence before the gap stays narrated.
 const room=reader.locator(".reader-room");
 await expect(reader.getByRole("button",{name:"Play narration"}).first()).toBeAttached();
 // The narrated sentence is there before it is read: the new view (#802) shows the text before the map has arrived,
 // so "the text is visible" no longer means "the reader follows already" (seen on the check host).
 await expect(room).toHaveAttribute("data-current-passage",/.+/,{timeout:25000});
 const passage=await room.getAttribute("data-current-passage");
 const writes:string[]=[];
 page.on("request",request=>{if(request.method()==="PUT"&&request.url().endsWith("/api/appearance"))writes.push(request.url());});
 // Browser shortcuts (print, Alt+key, find) are not reader keys, and P is no key at all.
 await page.keyboard.press("Control+p");
 await page.keyboard.press("Alt+p");
 await page.keyboard.press("Control+f");
 await page.keyboard.press("p");
 await page.keyboard.press("ArrowDown");
 await page.waitForTimeout(800);
 await expect(pages).toBeVisible();
 expect(await room.getAttribute("data-current-passage")).toBe(passage);
 await expect(page.getByRole("button",{name:/^Pause/})).toHaveCount(0);
 expect(writes).toEqual([]);
});

test("Contents navigation during a follow jump wins and is saved", async ({page}) => {
 const {book,ebook,map}=await fixture(page,"Follow interrupted","en-NZ");
 const interval=map.intervals.find((i:any)=>i.section===1&&i.start>104);
 expect((await page.request.post("/api/progress",{data:{recordingId:book.recordingId,trackId:book.tracks[0].id,position:interval.start+1,duration:book.tracks[0].duration,updatedAt:Date.now()}})).ok()).toBe(true);
 await page.setViewportSize({width:1440,height:900});
 await page.goto("/");
 await openRead(page);
 const room=page.locator(".inline-reader");
 await expect(room).toHaveAttribute("data-current-passage",interval.paragraphId);
 const sidebar=room.getByLabel("Contents sidebar");
 await sidebar.getByRole("button",{name:"Down the Rabbit-Hole",exact:true}).click();
 await expect(sidebar.getByRole("button",{name:"Down the Rabbit-Hole",exact:true})).toHaveAttribute("aria-current","location");
 await expect.poll(async()=>(await(await page.request.get(`/api/reader/${ebook}`)).json()).checkpoint?.locator.section).toBe(0);
 const before=(await(await page.request.get(`/api/reader/${ebook}`)).json()).checkpoint.revision;
 // Start a follow jump to chapter two and choose chapter one before it lands.
 await expect(room.locator(".reader-back-narration")).toBeEnabled();
 await page.evaluate(()=>{
  const scope=document.querySelector(".inline-reader")!;
  const read=scope.querySelector<HTMLButtonElement>(".reader-back-narration")!;
  const chapter=[...scope.querySelectorAll<HTMLButtonElement>('[aria-label="Contents sidebar"] button')].find(b=>b.textContent==="Down the Rabbit-Hole")!;
  read.click(); chapter.click();
 });
 await expect.poll(async()=>(await(await page.request.get(`/api/reader/${ebook}`)).json()).checkpoint.revision).toBeGreaterThan(before);
 await page.waitForTimeout(1500);
 await expect(sidebar.getByRole("button",{name:"Down the Rabbit-Hole",exact:true})).toHaveAttribute("aria-current","location");
 const saved=(await(await page.request.get(`/api/reader/${ebook}`)).json()).checkpoint;
 expect(saved.locator.section).toBe(0);
 expect(saved.origin).toBe("reading");
});

test("a chapter chosen while the book is still opening at its saved place wins", async ({page}) => {
 skipOnMobile(true,"desktop layout (min-width: 900px) is not reachable on a phone profile");
 const {book,ebook,manifest}=await fixture(page,"Chosen while opening");
 // A saved place in chapter one; the text itself is held back until chapter two has been chosen.
 const first=manifest.sections[0],second=manifest.sections[1];
 const place=first.paragraphs[0];
 expect((await page.request.put(`/api/reader/${ebook}/progress`,{data:{locator:{section:first.index,paragraphId:place.id,quote:place.text,progression:0},baseRevision:0,eventId:`opening-${randomUUID()}`,deviceId:"another-device",updatedAt:Date.now(),origin:"reading"}})).ok()).toBe(true);
 await page.addInitScript(()=>localStorage.setItem("sonder-follow-narration","off"));
 let release!:()=>void;const held=new Promise<void>(resolve=>{release=resolve;});
 let asked=0;
 await page.route(/\/api\/reader\/[^/]+\/prepared\/[0-9a-f]{16}\/parts\//,async route=>{asked++;await held;await route.continue().catch(()=>{});});
 await page.setViewportSize({width:1440,height:900});
 await page.goto(`/#read/${encodeURIComponent(book.workId)}`);
 const sidebar=page.locator(".inline-reader").getByLabel("Contents sidebar");
 await expect.poll(()=>asked).toBeGreaterThan(0);
 const chapter=sidebar.getByRole("button",{name:second.title.trim(),exact:true});
 await chapter.click();
 release();
 await expect(chapter).toHaveAttribute("aria-current","location");
 // The opening gave way: it does not bring the start of the book back, and chapter two is the place saved.
 await expect.poll(async()=>(await(await page.request.get(`/api/reader/${ebook}`)).json()).checkpoint?.locator.section).toBe(second.index);
 await expect(chapter).toHaveAttribute("aria-current","location");
});

test("back to narration right after a Contents navigation keeps following", async ({page}) => {
 skipOnMobile(true,"desktop layout (min-width: 900px) is not reachable on a phone profile");
 const {book,map}=await fixture(page,"Follow resumed","en-NZ");
 const interval=map.intervals.find((i:any)=>i.section===1&&i.start>104);
 expect((await page.request.post("/api/progress",{data:{recordingId:book.recordingId,trackId:book.tracks[0].id,position:interval.start+1,duration:book.tracks[0].duration,updatedAt:Date.now()}})).ok()).toBe(true);
 await page.setViewportSize({width:1440,height:900});
 await page.goto("/");
 await openRead(page);
 const room=page.locator(".inline-reader");
 await expect(room).toHaveAttribute("data-current-passage",interval.paragraphId);
 const sidebar=room.getByLabel("Contents sidebar");
 // The narrated chapter is also announced as "Narrating", the mark before the title as the desktop board draws it (#595).
 const two=sidebar.getByRole("button",{name:"Narrating The Pool of Tears",exact:true});
 await expect(two).toHaveAttribute("aria-current","location");
 // Choose chapter one, then go back to the narration within the second after
 // that navigation lands: the follow jump is our own layout, not navigation.
 await page.evaluate(()=>new Promise<void>(done=>{
  const scope=document.querySelector(".inline-reader")!;
  const chapter=[...scope.querySelectorAll<HTMLButtonElement>('[aria-label="Contents sidebar"] button')].find(b=>b.textContent==="Down the Rabbit-Hole")!;
  chapter.click();
  const wait=()=>{
   const back=scope.querySelector<HTMLButtonElement>(".reader-back-narration");
   if(chapter.getAttribute("aria-current")==="location"&&back&&!back.disabled){back.click();done();}
   else requestAnimationFrame(wait);
  };
  wait();
 }));
 await expect(two).toHaveAttribute("aria-current","location");
 await page.waitForTimeout(1500);
 await expect(two).toHaveAttribute("aria-current","location");
 await expect(room.locator(".reader-back-narration")).toBeDisabled();
});

// Records on every animation frame which paragraphs of which chapter are painted in the reader viewport.
async function sampleFrames(page:Page){
 await page.evaluate(()=>{
  const w=window as any;
  w.__frames=[];w.__mark="";
  const tick=()=>{
   const vp=document.querySelector(".inline-reader .reader-viewport")?.getBoundingClientRect();
   const shown:string[]=[];
   // The prepared text (#802) has the paragraphs in the band itself, each chapter file in its section.
   const prepared=document.querySelector(".inline-reader .reader-viewport .prepared-text");
   if(vp&&prepared)for(const p of Array.from(prepared.querySelectorAll<HTMLElement>("p[data-id]"))){
    const r=p.getBoundingClientRect(),section=p.closest("section[data-section]")?.getAttribute("data-section");
    const chapter=prepared.querySelector(`section[data-section="${section}"] h1`)?.textContent||"";
    if(r.right>vp.left+4&&r.left<vp.right-4&&r.bottom>vp.top&&r.top<vp.bottom)shown.push(`${chapter}/${p.dataset.id}`);
   }
   // The narrated sentence, while it is on the page itself.
   const followed=vp&&Array.from(document.querySelectorAll<HTMLElement>(".inline-reader .reader-viewport .sonder-follow")).find(e=>{
    const r=e.getBoundingClientRect();return r.right>vp.left+4&&r.left<vp.right-4&&r.bottom>vp.top&&r.top<vp.bottom;
   });
   w.__frames.push({mark:w.__mark,shown,followed:followed?.closest("[data-s]")?.getAttribute("data-s")??null});
   requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
 });
}
// Three tests a window, each beginning with the jump the one before ended with, so every step of the row is made.
for(const [label,viewport] of [["phone",{width:390,height:844}],["desktop",{width:1440,height:900}]] as const)
test.describe(()=>{
// A desktop's window has a desktop's pixels: at an iPhone profile's three to a point WebKit takes 5 s for a jump.
if(label==="desktop")test.use({deviceScaleFactor:1});
for(const [row,way] of [["near","sentence by sentence"],["over","across a chapter end and to the next one"],["far","by long jumps in both directions"]] as const)
test(`following narration on ${label} ${way} never paints another page on the way`,async({page})=>{
 skipOnMobile(label==="desktop","desktop layout (min-width: 900px) is not reachable on a phone profile");
 await page.setViewportSize(viewport);
 const {map,title}=await fixture(page,`Follow pages ${label} ${row}`);
 await start(page,title);
 const room=page.locator(".inline-reader");
 await sampleFrames(page);
 // The page shown before the first jump is where it starts from.
 await page.waitForFunction(()=>(window as any).__frames.some((f:any)=>f.shown.length));
 const slider=room.getByRole("slider",{name:/^Seek in /});
 // The slider moves in whole seconds.
 const at=(i:any)=>Math.ceil(i.start+0.01);
 const usable=map.intervals.filter((i:any)=>at(i)<i.end);
 const one=usable.filter((i:any)=>i.section===0),two=usable.filter((i:any)=>i.section===1);
 const late=one.length-6;
 const steps:[string,any][]=[
  // Sentence by sentence on a later page of a chapter, across the chapter end, and long jumps in both directions.
  ["chapter one late",one[late]],
  ["next sentence",one[late+1]],
  ["next sentence again",one[late+2]],
  ["chapter two start",two[0]],
  ["chapter two end",two[two.length-1]],
  ["chapter one end",one[one.length-1]],
  ["chapter two end again",two[two.length-1]],
 ];
 const from={near:0,over:2,far:4}[row],jumps=steps.slice(from,from+3);
 for(const [name,interval] of jumps){
  await page.evaluate((mark)=>{(window as any).__mark=mark;},name);
  await showControls(page,".inline-reader");
  await slider.fill(String(at(interval)));
  await expect(room).toHaveAttribute("data-current-passage",interval.paragraphId);
  await expect(room.locator(".reader-viewport .sonder-follow").first()).toBeVisible();
  // The jump is over when one of its frames has the narrated sentence on the page: on a loaded host the next frame
  // can come later than any fixed wait (#369). The half second after it is for a page painted by mistake.
  await page.waitForFunction(([mark,id])=>(window as any).__frames.some((f:any)=>f.mark===mark&&f.followed===id),[name,interval.paragraphId]);
  await page.waitForTimeout(500);
 }
 const frames:{mark:string;shown:string[]}[]=await page.evaluate(()=>(window as any).__frames);
 for(const [name] of jumps){
  const first=frames.findIndex(f=>f.mark===name);
  const origin=frames.slice(0,first).map(f=>f.shown).filter(s=>s.length).at(-1)||[];
  const painted=frames.filter(f=>f.mark===name).map(f=>f.shown).filter(s=>s.length);
  const target=painted.at(-1)||[];
  expect(painted.length,name).toBeGreaterThan(0);
  // A frame may show the page being left or the page being followed to, nothing else.
  const allowed=new Set([...origin,...target]);
  for(const shown of painted)expect(shown.filter(key=>!allowed.has(key)),name).toEqual([]);
 }
});
});

test("a cached sync map is not used once the server refuses it", async ({page}) => {
 const {book,map}=await fixture(page,"Changed narration","en-ZA");
 const interval=map.intervals.find((i:any)=>i.section===1&&i.start>104);
 await pauseAt(page,book,interval);
 const room=await openReader(page);
 // The map is loaded and cached on this device.
 await expect(room).toHaveAttribute("data-current-passage",interval.paragraphId);
 // The audio changes in place: the job summary is unchanged, but the server
 // no longer serves the map.
 await page.route("**/api/alignments/*/map",route=>route.fulfill({status:410,json:{error:"The ebook or audio changed. Rebuild this alignment before using it.",code:"alignment_stale"}}));
 await openReader(page);
 await expectNoMapShown(page,room);
});

test("a cached sync map survives a server that is restarting", async ({page}) => {
 const {book,map}=await fixture(page,"Restarting server","en-IE");
 const interval=map.intervals.find((i:any)=>i.section===1&&i.start>104);
 {
  await pauseAt(page,book,interval);
  const room=await openReader(page);
  await expect(room).toHaveAttribute("data-current-passage",interval.paragraphId);
  for(const failure of [
   {status:502,contentType:"text/html",body:"<html><body>Bad gateway</body></html>"},
   {status:503,json:{error:"The media drive is not available."}},
   {status:400,json:{error:"ENOENT: no such file or directory"}},
  ]){
   await page.unrouteAll({behavior:"wait"});
   await page.route("**/api/alignments/*/map",route=>route.fulfill(failure));
   await openReader(page);
   await expect(room).toHaveAttribute("data-current-passage",interval.paragraphId);
   expect(await page.evaluate(async()=>{
    const names=(await indexedDB.databases()).map(d=>d.name).filter(n=>n?.startsWith("sonder"));
    for(const name of names){
     const db=await new Promise<IDBDatabase>((ok,fail)=>{const r=indexedDB.open(name!);r.onsuccess=()=>ok(r.result);r.onerror=()=>fail(r.error);});
     if(!db.objectStoreNames.contains("preferences")){db.close();continue;}
     const keys=await new Promise<IDBValidKey[]>(ok=>{const r=db.transaction("preferences").objectStore("preferences").getAllKeys();r.onsuccess=()=>ok(r.result);});
     db.close();
     if(keys.some(k=>String(k).startsWith("reader-map:")))return true;
    }
    return false;
   })).toBe(true);
  }
 }
});
