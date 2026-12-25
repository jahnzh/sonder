// @projects firefox, mobile-chrome, mobile-firefox, mobile-safari, mobile-iphone-slice13-sw, webkit-iphone-now-playing
// Saves to this device: in WebKit each test needs a persistent context to store a Blob in IndexedDB (#523, #596).
import { test, expect, type Page } from "./device-store";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { readerFixture } from "../reader-fixture";
import { listenFace, openAudiobookPage, openListen, openRead } from "./now-playing";
import { playFromLibrary } from "./library-play";
import { skipWithoutBlobStore } from "./mobile";
import { installCpuThrottle } from "./cpu-throttle";
import {expectPlaysDeviceCopy,isDeviceCopySrc} from "./device-copy";
import { tapHead } from "./reader-controls";
// SONDER_E2E_CPU_THROTTLE=4 runs it on a processor slowed four times (Chromium).
installCpuThrottle(test);

// Books a test imports get a title unique to the run, so a repeat on the same server finds one
// "Play <title>" button, and leave the library afterwards, so what a test played does not become
// the latest played book that the next spec on the server finds in the dock.
const imported: string[] = [];
const unique = (title: string) => `${title} ${randomUUID().slice(0,8)}`;
async function importBook(page: Page, multipart: Record<string, unknown>) {
  const response = await page.request.post("/api/import", {multipart: multipart as any});
  expect(response.ok()).toBe(true);
  const id = (await response.json()).id as string;
  imported.push(id);
  return id;
}
test.afterEach(async ({page}) => {
  // The books leave first, so a hook that runs out of time still leaves the library as it found it. Then the
  // catalog routes go without waiting for a handler: "wait" sometimes never returned after the page gave up on a
  // catalog read, which held the hook to the test's timeout and skipped the clean-up (the handlers already ignore
  // a fulfil that comes too late, and errors after unrouting are dropped).
  for (const id of imported.splice(0)) expect((await page.request.delete(`/api/library/${id}`)).ok()).toBe(true);
  await page.unrouteAll({behavior:"ignoreErrors"});
});

async function instrument(page: Page) {
  await page.addInitScript(() => {
    const elements: HTMLAudioElement[] = [];
    (window as any).__audioElements = elements;
    const NativeAudio = window.Audio;
    window.Audio = class extends NativeAudio {
      constructor(src?: string) { super(src); elements.push(this); }
    };
  });
}
async function audioState(page: Page) {
  return page.evaluate(() => {
    const audio = ((window as any).__audioElements as HTMLAudioElement[]).find(a => !!a.src)!;
    return {position:audio.currentTime, duration:audio.duration, paused:audio.paused, src:audio.src};
  });
}
// Assigned until the element reports it (#662), as position-history's setPosition: a load still on its way can seek
// to its saved place after one assignment.
async function position(page: Page, value: number) {
  await expect.poll(async () => page.evaluate(value => {
    const audio = ((window as any).__audioElements as HTMLAudioElement[]).find(a => !!a.src)!;
    if (audio.readyState < 1 || !Number.isFinite(audio.duration) || audio.duration <= 0) return null;
    if (Math.abs(audio.currentTime - value) > 1e-6) {
      audio.currentTime=value;
      audio.dispatchEvent(new Event("timeupdate"));
    }
    return audio.currentTime;
  }, value)).toBeCloseTo(value, 5);
}
async function playAndPause(page: Page, title: string) {
  await playFromLibrary(page, title);
  const pause=page.locator(".player-dock").getByRole("button",{name:"Pause",exact:true});
  await expect(pause).toBeVisible();
  await pause.click();
  await expect.poll(async()=>(await audioState(page)).paused).toBe(true);
}
async function showReaderControls(page: Page) {
  const topbar=page.locator(".inline-reader .reader-topbar");
  if(await topbar.isVisible()) return;
  // A tap on the head shows the controls (#932).
  await tapHead(page,page.locator(".inline-reader"));
  await expect(topbar).toBeVisible();
}
// The Audiobook page, from Now playing (#593): Listen's book button, then the Book page's Audiobook row.
async function manage(page: Page) {
  const audiobook=await openAudiobookPage(page);
  await expect(audiobook.getByRole("radiogroup",{name:"Recordings",exact:true})).toBeVisible();
  return audiobook;
}
// Plays from on Now playing's Listen face (#593): the Audiobook page's picker, which keeps the place.
async function playFromListen(page: Page, source: string) {
  await listenFace(page).getByRole("button",{name:"Plays from",exact:true}).click();
  const picker=page.getByRole("dialog",{name:"Plays from",exact:true});
  await picker.getByRole("radio",{name:source,exact:true}).click();
  await expect(picker).toBeHidden();
  await expect(listenFace(page).getByRole("button",{name:"Plays from",exact:true})).toHaveText(source);
}
// Plays from: a picker that keeps the place (#530).
async function playFrom(page: Page, audiobook: ReturnType<Page["getByRole"]>, source: string) {
  await audiobook.getByRole("button",{name:/^Plays from: /}).click();
  const picker=page.getByRole("dialog",{name:"Plays from",exact:true});
  await picker.getByRole("radio",{name:source,exact:true}).click();
  await expect(picker).toBeHidden();
}
// Report a problem (administrator): what is faulty, the reason and a note.
async function report(page: Page, audiobook: ReturnType<Page["getByRole"]>, what: string, reason?: string) {
  await audiobook.getByRole("button",{name:"Report a problem",exact:true}).click();
  const dialog=page.getByRole("dialog",{name:"Report a problem",exact:true});
  await dialog.getByRole("radiogroup",{name:"What is faulty",exact:true}).getByRole("radio",{name:what,exact:true}).click();
  if(reason) await dialog.getByRole("radiogroup",{name:"Reason",exact:true}).getByRole("radio",{name:reason,exact:true}).click();
  await dialog.getByRole("button",{name:"Mark as faulty",exact:true}).click();
  await expect(dialog).toBeHidden();
}

// Both route the reader's answers (the library, a held progress save): once a service worker controls the page,
// WebKit's requests no longer pass page.route (#523), so it is blocked for them (#596).
test.describe("with no service worker",()=>{
  test.use({serviceWorkers:"block"});
  test("chapter progress persists; precision dragging previews, slows with distance and cancels safely; wide bars expand", async ({page})=>{
    await instrument(page);
    const appearance=await (await page.request.get("/api/appearance")).json();
    await page.route("**/api/books",async route=>{
      const response=await route.fetch(), books=await response.json();
      const alice=books.find((b:any)=>b.id==="alice");
      alice.tracks=alice.tracks.slice(0,1);
      alice.tracks[0].chapters=[{title:"Chapter one",start:0,end:120.12345678},{title:"Chapter two",start:120.12345678,end:300.12345678},{title:"Chapter three",start:300.12345678,end:alice.tracks[0].duration}];
      await route.fulfill({response,json:books});
    });
    try {
      // Settings › Playback saves the choice when it is made (#579).
      await page.goto("/#settings/playback");
      const scope=page.getByRole("radiogroup",{name:"Progress bar shows",exact:true});
      await scope.getByRole("radio",{name:"Current chapter",exact:true}).click();
      await expect.poll(async()=>(await (await page.request.get("/api/appearance")).json()).playback.progressScope).toBe("chapter");
      await page.reload();
      await expect(scope.getByRole("radio",{name:"Current chapter",exact:true})).toHaveAttribute("aria-checked","true");
      await page.getByRole("navigation", { name: "Main", exact: true }).getByRole("button",{name:"Library",exact:true}).click();
      await playAndPause(page,"Alice’s Adventures in Wonderland");
      await position(page,150.12345678);
      // The mouse's pointer id differs between engines (Chromium 1, Firefox 0): synthetic events use the real one.
      await page.evaluate(()=>addEventListener("pointerdown",event=>{(window as any).__pointerId=event.pointerId;},true));
      const pointerId=()=>page.evaluate(()=>(window as any).__pointerId as number);
      await openListen(page);
      const slider=page.getByRole("slider",{name:"Seek in chapter",exact:true});
      await expect.poll(async()=>Number(await slider.getAttribute("max"))).toBeCloseTo(180,8);
      await expect(slider).toHaveValue("30");
      await expect(slider).toHaveAttribute("aria-valuetext",/0:30 elapsed, 2:30 remaining in Chapter two/);
      const box=(await slider.boundingBox())!, width=box.width-18;
      const x=box.x+9+30/180*width, y=box.y+box.height/2;
      await page.mouse.move(x,y); await page.mouse.down();
      await page.mouse.move(x,y-156);
      await expect(slider).toHaveValue("30");
      await page.mouse.move(x+60,y-156,{steps:5});
      const fine=Number(await slider.inputValue())-30;
      expect(fine).toBe(Math.floor(30+60/width*180/4)-30);
      expect((await audioState(page)).position).toBeCloseTo(150,0);
      await page.mouse.up();
      await expect.poll(async()=>(await audioState(page)).position).toBeCloseTo(150+fine,0);
      await slider.fill("30");
      await page.mouse.move(x,y); await page.mouse.down();
      await page.mouse.move(x+60,y,{steps:5}); await page.mouse.up();
      const normal=(await audioState(page)).position-150;
      expect(normal/fine).toBeCloseTo(4,0);
      await slider.fill("30");
      await page.mouse.move(x,y); await page.mouse.down();
      await page.mouse.move(x+30,y);
      await slider.dispatchEvent("pointercancel",{pointerId:await pointerId()});
      await page.mouse.up();
      expect((await audioState(page)).position).toBeCloseTo(150,0);
      await slider.focus(); await page.keyboard.press("ArrowRight");
      await expect.poll(async()=>(await audioState(page)).position).toBeCloseTo(151,0);
      // Release coordinates must not add an unseen final movement to the preview.
      await slider.fill("30");
      await page.mouse.move(x,y); await page.mouse.down();
      await page.mouse.move(x+30,y-156);
      const shown=Number(await slider.inputValue());
      await slider.locator("..").dispatchEvent("pointerup",{pointerId:await pointerId(),clientX:x+130,clientY:y});
      await page.mouse.up();
      await expect.poll(async()=>(await audioState(page)).position).toBeCloseTo(120.12345678+shown,5);
      await slider.fill("31");
      const mobileWidth=box.width;
      await page.screenshot({path:"artifacts/playback-chapter-mobile.png",fullPage:true});
      await page.setViewportSize({width:1440,height:1000});
      // Listen keeps its rows in one column of at most 560 on a wide window (#593): the bar fills it.
      // No box for a moment right after the resize is "not yet", not an error: the poll must try again (#873).
      await expect.poll(async()=>(await slider.boundingBox())?.width??0).toBeGreaterThan(mobileWidth*1.5);
      expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBe(1440);
      await page.screenshot({path:"artifacts/playback-chapter-desktop.png",fullPage:true});
      await listenFace(page).getByRole("button",{name:"Close now playing",exact:true}).click();
      await page.setViewportSize({width:390,height:844});
      await page.getByRole("navigation", { name: "Main", exact: true }).getByRole("button",{name:"Settings",exact:true}).click();
      await page.getByRole("button",{name:/^Playback\b/}).click();
      await page.getByRole("radiogroup",{name:"Progress bar shows",exact:true}).getByRole("radio",{name:"Whole audiobook",exact:true}).click();
      await openListen(page);
      await expect(page.getByRole("slider",{name:"Seek in audiobook",exact:true})).toHaveValue("151");
      expect((await audioState(page)).paused).toBe(true);
      await page.setViewportSize({width:320,height:740});
      expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBe(320);
    } finally { await page.request.put("/api/appearance",{data:appearance}); }
  });

  test("whole-audiobook seeking crosses real audio files and preserves pause",async({page})=>{
    await instrument(page);
    const title=unique("Timeline across files");
    const id=await importBook(page,{title,author:"Playback QA",one:{name:"One.mp3",mimeType:"audio/mpeg",buffer:readFileSync("server/demo/alice-01.mp3")},two:{name:"Two.mp3",mimeType:"audio/mpeg",buffer:readFileSync("server/demo/alice-01.mp3")}});
    const book=(await (await page.request.get("/api/books")).json()).find((b:any)=>b.id===id);
    let releaseFirst!:()=>void,held=false;
    const firstRequest=new Promise<void>(resolve=>{releaseFirst=resolve;});
    await page.route("**/api/progress",async route=>{
      if(route.request().method()==="POST" && route.request().postDataJSON().recordingId===book.recordingId && !held){
        held=true;
        await firstRequest;
      }
      await route.continue();
    });
    try {
    await page.goto("/");
    await playAndPause(page,title);
    await expect.poll(()=>held).toBe(true);
    await openListen(page);
    const length=book.tracks[0].duration;
    const slider=page.getByRole("slider",{name:"Seek in audiobook",exact:true});
    await slider.fill(String(Math.round(length+100)));
    await expect.poll(async()=>(await audioState(page)).src).toContain(book.tracks[1].id);
    await expect.poll(async()=>(await audioState(page)).position).toBeCloseTo(100,0);
    expect((await audioState(page)).paused).toBe(true);
    releaseFirst();
    await expect.poll(async()=>{
      const current=(await(await page.request.get("/api/books")).json()).find((b:any)=>b.id===id);
      return current.progress?.trackId;
    }).toBe(book.tracks[1].id);
    } finally { releaseFirst(); }
  });
});

/** A book with its EPUB, paused at 160 s, the service worker in control and Now playing on its Read face. */
async function openedAt160(page: Page) {
  skipWithoutBlobStore();
  await instrument(page);
  const title=unique("Managed playback story");
  const id=await importBook(page,{title,author:"Playback QA",file:{name:"Chapter.mp3",mimeType:"audio/mpeg",buffer:readFileSync("server/demo/alice-01.mp3")}});
  const book=(await(await page.request.get("/api/books")).json()).find((b:any)=>b.id===id);
  expect((await page.request.post(`/api/ebooks/import?workId=${book.workId}`,{multipart:{file:{name:"Companion.epub",mimeType:"application/epub+zip",buffer:await readerFixture()}}})).ok()).toBe(true);
  await page.goto("/");
  await page.evaluate(async()=>{await navigator.serviceWorker.ready;});
  await page.reload();
  await page.waitForFunction(()=>!!navigator.serviceWorker.controller);
  await playAndPause(page,title);
  await position(page,160);
  // Now playing opens the Read face (#593).
  await openRead(page);
  return book;
}
/** From Listen, its head's book button opens the Book page (#532); its This device switch saves the book. */
async function keepOnBookPage(page: Page) {
  await listenFace(page).getByRole("button",{name:"Open this book’s page",exact:true}).click();
  const bookPage=page.getByRole("region",{name:"Book",exact:true});
  await expect(bookPage).toBeVisible();
  await expect(bookPage.getByRole("button",{name:"Read",exact:true})).toBeEnabled();
  const keep=bookPage.getByRole("switch",{name:"Keep on this device",exact:true});
  await keep.click();
  await expect(keep).toHaveAttribute("aria-checked","true");
  await expect(page.locator("#book-keep-line")).toHaveText(/^Audiobook and ebook · /,{timeout:20000});
}

test("playback opens the reader and title page, which keeps the book on this device",async({page})=>{
  await openedAt160(page);
  await expect(page.locator(".inline-reader .reader-viewport .prepared-text").getByText("Alice was beginning to get very tired",{exact:false})).toBeVisible();
  await showReaderControls(page);
  await page.locator(".inline-reader .reader-topbar").getByRole("radio",{name:"Listen",exact:true}).click();
  await keepOnBookPage(page);
  // Back to Listen, on the source the player chooses.
  await page.goBack();
  await expect(listenFace(page)).toBeVisible();
  await expect(listenFace(page).getByRole("button",{name:"Plays from",exact:true})).toHaveText("Automatic");
});

test("a book kept on this device plays from the device's copy and the server's, at the same place",async({page})=>{
  const book=await openedAt160(page);
  await showReaderControls(page);
  await page.locator(".inline-reader .reader-topbar").getByRole("radio",{name:"Listen",exact:true}).click();
  await keepOnBookPage(page);
  // Back to Listen: Plays from switches the source and keeps the place (#593).
  await page.goBack();
  await expect(listenFace(page)).toBeVisible();
  await expect(listenFace(page).getByRole("button",{name:"Plays from",exact:true})).toHaveText("Automatic");
  await playFromListen(page,"Device copy");
  // The device copy plays: the service worker's address of the stored chunks (#783), answered by the worker itself.
  await expectPlaysDeviceCopy(page,async()=>(await audioState(page)).src,book.tracks[0].id);
  // The new source seeks to the place once it has loaded (Firefox reports the switch before the seek).
  await expect.poll(async()=>(await audioState(page)).position).toBeCloseTo(160,0);
  expect((await audioState(page)).paused).toBe(true);
  await playFromListen(page,"Server copy");
  await expect.poll(async()=>(await audioState(page)).src).toContain("?source=server");
  await expect.poll(async()=>(await audioState(page)).position).toBeCloseTo(160,0);
  const response=await page.evaluate(async(id)=>{
    const response=await fetch(`/api/media/${id}?source=server`,{headers:{Range:"bytes=0-43"}});
    return {status:response.status,source:response.headers.get("X-Sonder-Media-Source")};
  },book.tracks[0].id);
  expect(response).toEqual({status:206,source:"server"});
});

/** A book kept on this device and playing from the server's copy, paused at 160 s, with its Audiobook page open. */
async function managed(page: Page, name: string) {
  skipWithoutBlobStore();
  await instrument(page);
  const title=unique(name);
  const id=await importBook(page,{title,author:"Playback QA",file:{name:"Chapter.mp3",mimeType:"audio/mpeg",buffer:readFileSync("server/demo/alice-01.mp3")}});
  const book=(await(await page.request.get("/api/books")).json()).find((b:any)=>b.id===id);
  // Its place is saved first, so the player opens on this book, paused there.
  expect((await page.request.post("/api/progress",{data:{recordingId:book.recordingId,trackId:book.tracks[0].id,position:160,duration:book.tracks[0].duration,updatedAt:Date.now()}})).ok()).toBe(true);
  await page.goto("/");
  await page.evaluate(async()=>{await navigator.serviceWorker.ready;});
  await page.reload();
  await page.waitForFunction(()=>!!navigator.serviceWorker.controller);
  // Kept on this device, and played from the server's copy.
  await openListen(page);
  await listenFace(page).getByRole("switch",{name:"Keep on this device",exact:true}).click();
  await expect(page.locator("#listen-keep-line")).toHaveText(/^Audiobook · /,{timeout:20000});
  await playFromListen(page,"Server copy");
  await expect.poll(async()=>(await audioState(page)).src).toContain("?source=server");
  await expect.poll(async()=>(await audioState(page)).position).toBeCloseTo(160,0);
  const bookPage=page.getByRole("region",{name:"Book",exact:true});
  // Flagging and removing a copy is the Audiobook page's (#530), and only the page.
  await listenFace(page).getByRole("button",{name:"Open this book’s page",exact:true}).click();
  await bookPage.getByRole("button",{name:/^Audiobook /}).click();
  const manager=page.getByRole("region",{name:"Audiobook",exact:true});
  await expect(manager).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(manager.getByRole("button",{name:/^Plays from: Server copy$/})).toBeEnabled();
  return {id,title,book,manager};
}
/** What a mark or a removal leaves alone: the entry, the place and the files. */
async function expectKept(page: Page, id: string) {
  expect((await audioState(page)).paused).toBe(true);
  const stored=async()=>(await(await page.request.get("/api/books")).json()).find((b:any)=>b.id===id);
  await expect.poll(async()=>(await stored()).progress?.position??-1).toBeGreaterThanOrEqual(160);
  const after=await stored();
  expect(after.inLibrary).toBe(true);
  expect(after.tracks).toHaveLength(1);
}

test("a device copy marked faulty no longer plays",async({page})=>{
  const {id,book,manager}=await managed(page,"Managed faulty copy");
  await report(page,manager,"Device copy");
  // The device copy's row says it is marked, and its dialog says so with the reason.
  const deviceRow=manager.getByRole("button",{name:"Device copy Marked faulty",exact:true});
  await expect(deviceRow).toBeVisible();
  await deviceRow.click();
  const copy=page.getByRole("dialog",{name:"Device copy",exact:true});
  await expect(copy.getByText("Device copy marked faulty",{exact:true})).toBeVisible();
  await copy.getByRole("button",{name:"Close dialog",exact:true}).click();
  // The marked device copy no longer plays: the element streams the track instead (#783c: the device copy's own
  // address is /api/media/<track> too, so the poll also requires a source that is not the device copy).
  await expect.poll(async()=>{const src=(await audioState(page)).src;return src.includes(`/api/media/${book.tracks[0].id}`)&&!isDeviceCopySrc(src,book.tracks[0].id);}).toBe(true);
  await expectKept(page,id);
});

test("a device copy marked faulty stays marked and unplayed after a reload",async({page})=>{
  const {id,title,book,manager}=await managed(page,"Managed faulty reload");
  await report(page,manager,"Device copy");
  await expect(manager.getByRole("button",{name:"Device copy Marked faulty",exact:true})).toBeVisible();
  // The page's address survives a reload, and so does the mark.
  await page.reload();
  await expect(manager.getByRole("button",{name:"Device copy Marked faulty",exact:true})).toBeVisible();
  await page.getByRole("navigation", { name: "Main", exact: true }).getByRole("button",{name:"Library",exact:true}).click();
  await playFromLibrary(page, title);
  await expect(page.locator(".player-dock").getByRole("button",{name:"Pause",exact:true})).toBeVisible();
  await page.locator(".player-dock").getByRole("button",{name:"Pause",exact:true}).click();
  expect(isDeviceCopySrc((await audioState(page)).src,book.tracks[0].id)).toBe(false);
  await manage(page);
  await expect(manager.getByRole("button",{name:"Device copy Marked faulty",exact:true})).toBeVisible();
  await expectKept(page,id);
});

test("removing the device copy asks once and clears its mark",async({page})=>{
  const {id,manager}=await managed(page,"Managed removed copy");
  await report(page,manager,"Device copy");
  // Removing the device copy asks once, says what stays, and clears its mark.
  await manager.getByRole("button",{name:"Device copy Marked faulty",exact:true}).click();
  await page.getByRole("dialog",{name:"Device copy",exact:true}).getByRole("button",{name:"Remove from this device",exact:true}).click();
  const confirm=page.getByRole("dialog",{name:"Remove from this device?",exact:true});
  await expect(confirm).toHaveAccessibleDescription("Your place and the library entry stay.");
  await confirm.getByRole("button",{name:"Remove",exact:true}).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(manager.getByRole("listitem").filter({hasText:"Device copy"})).toHaveText("Device copyNone");
  await expect(manager.getByRole("button",{name:/^Device copy/})).toHaveCount(0);
  await expect(manager.getByText("Marked faulty",{exact:true})).toHaveCount(0);
  await expectKept(page,id);
});

test("a recording marked faulty rules out every source until the mark is cleared",async({page})=>{
  const {id,book,manager}=await managed(page,"Managed faulty recording");
  await report(page,manager,"Recording","Wrong language");
  await expect(manager.getByText("Recording marked faulty",{exact:true})).toBeVisible();
  await expect(manager.getByRole("radio",{name:/Marked faulty/})).toHaveAttribute("aria-checked","true");
  // A faulty recording rules out every source.
  await manager.getByRole("button",{name:/^Plays from: /}).click();
  for (const source of ["Automatic","Device copy","Server copy","Original stream"])
    await expect(page.getByRole("dialog",{name:"Plays from",exact:true}).getByRole("radio",{name:source,exact:true})).toBeDisabled();
  await page.keyboard.press("Escape");
  const saved=(await(await page.request.get(`/api/recordings/${book.recordingId}/sources`)).json());
  expect(saved.faults.recording.reason).toBe("wrong-language");
  expect((await page.request.get(`/api/media/${book.tracks[0].id}`)).status()).toBe(409);
  await manager.getByRole("button",{name:"Clear the mark",exact:true}).click();
  await expect(manager.getByText("Recording marked faulty",{exact:true})).toHaveCount(0);
  await expect(manager.getByRole("alert")).toHaveCount(0);
  await expectKept(page,id);
  await page.screenshot({path:"artifacts/playback-versions-mobile.png",fullPage:true});
});

test("switching audiobook versions resumes each recording's own checkpoint", { tag: "@smoke" },async({page})=>{
  await instrument(page);
  const title=unique("Release choice");
  const id=await importBook(page,{title,author:"Version QA",file:{name:"Chapter.mp3",mimeType:"audio/mpeg",buffer:readFileSync("server/demo/alice-01.mp3")}});
  const english=(await(await page.request.get("/api/books")).json()).find((b:any)=>b.id===id);
  // A second recording of the same work on the same audio file (#530: the Audiobook page lists the work's recordings).
  const suffix=Math.random().toString(36).slice(2,8);
  const french={editionId:`edition-french-${suffix}`,recordingId:`recording-french-${suffix}`,trackId:`track-french-${suffix}`};
  expect((await page.request.post("/api/test/seed-local-audio",{data:{relPath:`imports/${english.tracks[0].id}.mp3`,editionId:french.editionId,recordingId:french.recordingId,trackId:french.trackId,workId:english.workId,narrator:"French Reader",language:"French",duration:english.tracks[0].duration}})).ok()).toBe(true);
  // The seeded recording leaves the library after the test too (#645).
  imported.push(french.editionId);
  await page.request.post("/api/progress",{data:{recordingId:french.recordingId,trackId:french.trackId,position:42,duration:english.tracks[0].duration,updatedAt:Date.now()}});
  // The French entry gets a title of its own in GET /api/books (the Library shows one tile per work, #577).
  await page.route("**/api/books",async route=>{
    const response=await route.fetch(), all=await response.json();
    for (const b of all) if(b.recordingId===french.recordingId) b.title=`${title} French`;
    // A read the app gave up on meanwhile is already answered.
    await route.fulfill({response,json:all}).catch(()=>{});
  });
  // The Library has one tile per work (#577): the English recording is the chosen one its Book page's Listen plays.
  expect((await page.request.put(`/api/works/${encodeURIComponent(english.workId)}/recording`,{data:{recordingId:english.recordingId}})).ok()).toBe(true);
  await page.goto("/");
  await playAndPause(page,title);
  await position(page,210);
  const dialog=await manage(page);
  await dialog.getByRole("radio",{name:/French Reader/}).click();
  // French has an older checkpoint than the English place being left: it is offered, not applied.
  await page.getByRole("button",{name:"Resume saved position (00:00:42)",exact:true}).click();
  await expect.poll(async()=>(await audioState(page)).src).toContain(french.trackId);
  await expect.poll(async()=>(await audioState(page)).position).toBeGreaterThanOrEqual(42);
  expect((await audioState(page)).position).toBeLessThan(50);
  await dialog.getByRole("radio",{name:/Version QA/}).click();
  await page.getByRole("button",{name:"Resume saved position (00:03:30)",exact:true}).click();
  await expect.poll(async()=>(await audioState(page)).src).toContain(english.tracks[0].id);
  await expect.poll(async()=>(await audioState(page)).position).toBeGreaterThanOrEqual(210);
  expect((await audioState(page)).position).toBeLessThan(220);
});

test.describe("touch seeking",()=>{
  test.use({hasTouch:true,isMobile:true});
  test("releasing a fine-seek gesture keeps the exact previewed destination",async({page,context,browserName})=>{
    test.skip(browserName!=="chromium","Touch input is sent through CDP, which only Chromium has");
    await instrument(page);
    const title=unique("Touch seek story");
    await importBook(page,{title,author:"Seek QA",file:{name:"Chapter.mp3",mimeType:"audio/mpeg",buffer:readFileSync("server/demo/alice-01.mp3")}});
    await page.goto("/");
    await playAndPause(page,title);
    await position(page,200);
    await openListen(page);
    const slider=page.getByRole("slider",{name:"Seek in audiobook",exact:true});
    await slider.scrollIntoViewIfNeeded();
    const cdp=await context.newCDPSession(page);
    const box=(await slider.boundingBox())!,width=box.width-18,length=Number(await slider.getAttribute("max"));
    const x=box.x+9+200/length*width, y=box.y+box.height/2;
    await page.evaluate(()=>{
      (window as any).__seekEvents=[];
      const audio=((window as any).__audioElements as HTMLAudioElement[]).find(a=>!!a.src)!;
      audio.addEventListener("seeking",()=> (window as any).__seekEvents.push(audio.currentTime));
    });
    const touch=async(type:"touchStart"|"touchMove"|"touchEnd",tx=x,ty=y)=>cdp.send("Input.dispatchTouchEvent",{type,touchPoints:type==="touchEnd"?[]:[{x:tx,y:ty,id:1}]});
    await touch("touchStart");
    await touch("touchMove",x,y-156);
    await touch("touchMove",x+60,y-156);
    // Touch moves are coalesced by the browser. Read the preview after it paints.
    await expect(slider).toHaveValue(String(Math.floor(200+60/width*length/4)));
    await page.evaluate(()=>new Promise(requestAnimationFrame));
    const preview=Number(await slider.inputValue());
    const text=await slider.getAttribute("aria-valuetext");
    expect((await audioState(page)).position).toBeCloseTo(200,0);
    await touch("touchEnd");
    await expect.poll(async()=>(await audioState(page)).position,{message:JSON.stringify(await page.evaluate(()=>(window as any).__seekEvents))}).toBeCloseTo(preview,0);
    await expect(slider).toHaveAttribute("aria-valuetext",text!);
    expect(await page.evaluate(()=>(window as any).__seekEvents)).toEqual([preview]);

    await listenFace(page).getByRole("button",{name:"Close now playing",exact:true}).click();
    const compact=page.getByRole("slider",{name:"Playback position",exact:true});
    const compactBox=(await compact.boundingBox())!,compactWidth=compactBox.width-18;
    const cx=compactBox.x+9+preview/length*compactWidth,cy=compactBox.y+compactBox.height/2;
    await touch("touchStart",cx,cy);
    await touch("touchMove",cx,cy-156);
    await touch("touchMove",cx+45,cy-156);
    await expect(compact).toHaveValue(String(Math.floor(preview+45/compactWidth*length/4)));
    await page.evaluate(()=>new Promise(requestAnimationFrame));
    const compactPreview=Number(await compact.inputValue());
    await touch("touchEnd");
    await expect.poll(async()=>(await audioState(page)).position).toBe(compactPreview);
    expect(await page.evaluate(()=>(window as any).__seekEvents)).toEqual([preview,compactPreview]);
  });
});

test.describe("failed source retry",()=>{
 test.use({serviceWorkers:"block"});
 test("a failed source reload preserves the saved listening position on retry",async({page})=>{
  await instrument(page);
  const title=unique("Retry checkpoint");
  const id=await importBook(page,{title,author:"Playback QA",file:{name:"Chapter.mp3",mimeType:"audio/mpeg",buffer:readFileSync("server/demo/alice-01.mp3")}});
  const book=(await(await page.request.get("/api/books")).json()).find((b:any)=>b.id===id);
  await page.goto("/");await playAndPause(page,title);await position(page,160);
  await page.evaluate(() => ((window as any).__audioElements as HTMLAudioElement[]).find(a => !!a.src)!.dispatchEvent(new Event("pause")));
  await expect.poll(async()=>(await(await page.request.get("/api/books")).json()).find((b:any)=>b.id===id).progress?.position).toBeGreaterThanOrEqual(159);
  await page.getByRole("button",{name:`Open title page for ${title}`,exact:true}).click();
  await page.getByRole("region",{name:"Book",exact:true}).getByRole("button",{name:/^Audiobook /}).click();
  const manager=page.getByRole("region",{name:"Audiobook",exact:true});
  const source=(url:URL)=>url.pathname===`/api/media/${book.tracks[0].id}` && url.searchParams.get("source")==="server";
  await page.route(source,route=>route.abort());
  await playFrom(page,manager,"Server copy");
  await expect.poll(()=>page.evaluate(() => ((window as any).__audioElements as HTMLAudioElement[]).find(a => !!a.src)?.error?.code)).toBeTruthy();
  await page.unroute(source);
  await page.locator(".player-dock").getByRole("button",{name:"Play",exact:true}).click();
  await expect.poll(async()=>(await audioState(page)).position).toBeGreaterThanOrEqual(159);
  await expect.poll(async()=>(await(await page.request.get("/api/books")).json()).find((b:any)=>b.id===id).progress?.position).toBeGreaterThanOrEqual(159);
});
});

test.describe("the end of a file plays the next file",()=>{
 // Else the service worker reads the library, past the page's routes.
 test.use({serviceWorkers:"block"});
 /** Plays the last second of the first of two files. `given` are chapter starts the server takes; its answers then have
  *  `shown` in place of the last. The second file's one chapter starts `mark` seconds into it. */
 async function playsNextFile(page:Page,name:string,given:(length:number)=>number[],shown:(length:number)=>number,mark=0){
  await instrument(page);
  const title=unique(name);
  const file=(name:string)=>({name,mimeType:"audio/mpeg",buffer:readFileSync("server/demo/alice-01.mp3")});
  const id=await importBook(page,{title,author:"Playback QA",one:file("One.mp3"),two:file("Two.mp3")});
  const book=(await(await page.request.get("/api/books")).json()).find((b:any)=>b.id===id);
  const length=book.tracks[0].duration as number;
  const ms=(seconds:number)=>Math.round(seconds*1000)/1000;
  const starts=given(length).map(ms),from=String(starts.at(-1)),to=String(ms(shown(length)));
  const chapters=[...starts,ms(length+mark)].map((start,index)=>({title:`Part ${index+1}`,start}));
  expect((await page.request.put(`/api/recordings/${book.recordingId}/chapters`,{data:{chapters}})).ok()).toBe(true);
  let changed=false,marked=!mark;
  await page.route(/\/api\/(library|books|works)/,async route=>{
   if(route.request().method()!=="GET")return route.fallback();
   // Without the tag of an answer it holds the browser gets a whole one, never a 304.
   const headers=await route.request().allHeaders();
   delete headers["if-none-match"];
   const answer=await route.fetch({headers}),text=await answer.text();
   const late=text.replace(/"(start|end)":([\d.]+)(?=[,}])/g,(whole,key,value)=>value===from?`"${key}":${to}`:whole);
   changed||=late!==text;
   // Before chapters given by hand the server puts one at the file's beginning; before a file's own markers it does not.
   const body=mark?late.replace(/\{[^{}]*"continuesPrevious":true[^{}]*\},/g,""):late;
   marked||=body!==late;
   await route.fulfill({response:answer,body});
  });
  await page.goto("/");await playAndPause(page,title);
  expect(changed&&marked).toBe(true);
  const {duration,src}=await audioState(page);
  expect(src).toContain(book.tracks[0].id);
  await position(page,duration-1);
  await page.locator(".player-dock").getByRole("button",{name:"Play",exact:true}).click();
  await expect.poll(async()=>(await audioState(page)).src).toContain(book.tracks[1].id);
  await expect.poll(async()=>{const now=await audioState(page);return !now.paused&&now.position>0;}).toBe(true);
  // From its beginning, also when its first chapter starts later.
  if(mark)expect((await audioState(page)).position).toBeLessThan(mark);
  return duration;
 }
 test("after a last chapter that starts just past the length the browser gives the file, from its beginning before its first chapter",async({page})=>{
  let start=0;
  const duration=await playsNextFile(page,"Past the end",length=>[0,20,length-.5],length=>start=length+.5,60);
  expect(start).toBeGreaterThan(duration);
 });
 test("after two last chapters that start at the same second",async({page})=>{
  // Only a safeguard: the server drops a file's marker at the second of another, and the Edit page refuses one.
  await playsNextFile(page,"Same second at the end",()=>[0,20,20.25],()=>20);
 });
});
