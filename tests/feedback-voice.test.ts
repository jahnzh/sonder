import { test } from "node:test";
import assert from "node:assert/strict";
import { draftLifetime, startVoiceSession, voiceRecovery, type VoiceNote } from "../src/feedback/voice-drafts.ts";
import { uploadVoiceNote } from "../src/feedback/voice-upload.ts";

function syntheticNote(): VoiceNote {
  return {
    savedAt: Date.now(), category: "idea", includeScreenshot: true, submitted: true,
    draft: {
      id: crypto.randomUUID(), duration: 1200,
      audio: new Blob([new Uint8Array(1024).fill(7)], { type: "audio/webm" }),
      screenshot: new Blob(["redacted"], { type: "image/jpeg" }),
      snapshot: {
        schema: 1, pressed_at: 100, page: "settings", trail: [],
        device: { native: false, standalone: false, online: true },
        viewport: { width: 400, height: 800 },
      },
    },
  };
}

function tab(items: Record<string, string> = {}) {
  return Object.assign(items, {
    getItem: (key: string) => items[key] ?? null,
    setItem: (key: string, value: string) => { items[key] = value; },
    removeItem: (key: string) => { delete items[key]; },
  });
}

function database() {
  const items = new Map<string, VoiceNote>();
  return {
    items,
    get: async (key: string) => structuredClone(items.get(key)),
    put: async (note: VoiceNote, key: string) => { items.set(key, structuredClone(note)); },
    delete: async (key: string) => { items.delete(key); },
  };
}

const sender = "https://one.example:1";

test("a stalled JSON body times out and a same-tab retry sends identical multipart fields and ID", async (t) => {
  const session = tab();
  const rows = database();
  const note = syntheticNote();
  const recovery = voiceRecovery(sender, rows, () => session);
  assert.equal(await recovery.save(note), true);
  const requests: Request[] = [];
  const controller = new AbortController();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const first = uploadVoiceNote(note, controller, async (path, init) => {
    requests.push(new Request("https://one.example/api" + path, init));
    return new Response(new ReadableStream()).json();
  });
  t.mock.timers.tick(60_000);
  await assert.rejects(first, /timed out/);
  assert.ok(controller.signal.aborted);
  t.mock.timers.reset();

  const afterReload = voiceRecovery(sender, rows, () => session);
  const restored = await afterReload.load();
  assert.ok(restored && "draft" in restored && restored.submitted);
  assert.equal(requests.length, 1);
  const id = await uploadVoiceNote(restored, new AbortController(), async (path, init) => {
    requests.push(new Request("https://one.example/api" + path, init));
    return { report: { id: 12 } };
  });
  assert.equal(id, 12);
  assert.equal(requests.length, 2);
  for (const request of requests) {
    assert.equal(request.method, "POST");
    assert.equal(request.url, "https://one.example/api/feedback/voice");
    assert.equal(request.headers.get("X-Sonder-Feedback-Id"), note.draft.id);
    assert.match(request.headers.get("content-type")!, /^multipart\/form-data; boundary=/);
    const form = await request.formData();
    assert.deepEqual(await (form.get("audio") as Blob).bytes(), await note.draft.audio.bytes());
    assert.equal(await (form.get("screenshot") as Blob).text(), "redacted");
    assert.equal(form.get("category"), "idea");
    assert.equal(form.get("page"), "settings");
    assert.equal(form.get("duration_ms"), "1200");
    assert.deepEqual(JSON.parse(String(form.get("snapshot"))), note.draft.snapshot);
  }
  afterReload.remove(restored.draft.id);
  assert.equal(await recovery.load(), undefined);
  assert.equal(rows.items.size, 0);
});

test("Stop waiting settles an uncooperative transport and ignores late success", async () => {
  const controller = new AbortController();
  let finish!: (value: { report: { id: number } }) => void;
  const first = uploadVoiceNote(syntheticNote(), controller, () => new Promise((resolve) => { finish = resolve; }));
  controller.abort();
  await assert.rejects(first, { name: "AbortError" });
  finish({ report: { id: 7 } });
  await assert.rejects(first, { name: "AbortError" });
});

test("synchronous form and snapshot failures reject before sending and leave the note retryable", async () => {
  const note = syntheticNote();
  const post = async () => { throw new Error("unexpected POST"); };
  const broken = { ...note.draft, audio: {} as Blob };
  await assert.rejects(uploadVoiceNote({ ...note, draft: broken }, new AbortController(), post), TypeError);
  const cycle = { ...note.draft.snapshot };
  Object.assign(cycle, { cycle });
  await assert.rejects(uploadVoiceNote({ ...note, draft: { ...note.draft, snapshot: cycle } }, new AbortController(), post), /circular/i);
  assert.equal(await uploadVoiceNote(note, new AbortController(), async () => ({ report: { id: 4 } })), 4);
});

test("recovery isolates accounts, servers and tabs, omits excluded images and expires at one hour", async (t) => {
  const rows = database();
  const session = tab();
  const note = syntheticNote();
  t.mock.timers.enable({ apis: ["Date"], now: note.savedAt });
  note.includeScreenshot = false;
  const recovery = voiceRecovery(sender, rows, () => session);
  assert.ok(await recovery.save(note));
  assert.equal(await voiceRecovery("https://one.example:2", rows, () => session).load(), undefined);
  assert.equal(await voiceRecovery("https://two.example:1", rows, () => session).load(), undefined);
  assert.equal(await voiceRecovery(sender, rows, tab).load(), undefined);
  t.mock.timers.tick(draftLifetime - 1);
  const restored = await recovery.load();
  assert.ok(restored && "draft" in restored);
  assert.equal(restored.draft.screenshot, null);
  await uploadVoiceNote(restored, new AbortController(), async (_, init) => {
    assert.equal((init.body as FormData).has("screenshot"), false);
    return { report: { id: 3 } };
  });
  t.mock.timers.tick(1);
  assert.equal(await recovery.load(), undefined);
  assert.equal(rows.items.size, 0);
});

test("discard during a pending write cannot revive an old draft or remove its replacement", async () => {
  const rows = database();
  const session = tab();
  const note = syntheticNote();
  let proceed!: () => void;
  const delayed = voiceRecovery(sender, { ...rows, put: async (value, key) => {
    await new Promise<void>((resolve) => { proceed = resolve; });
    await rows.put(value, key);
  } }, () => session);
  const pending = delayed.save(note);
  delayed.remove(note.draft.id);
  const next = syntheticNote();
  const recovery = voiceRecovery(sender, rows, () => session);
  await recovery.save(next);
  proceed();
  assert.equal(await pending, false);
  const replacement = await recovery.load();
  assert.ok(replacement && "draft" in replacement && replacement.draft.id === next.draft.id);
  assert.equal(rows.items.size, 1);
  recovery.remove(next.draft.id);
  assert.equal(await recovery.load(), undefined);
  assert.equal(rows.items.size, 0);
});

test("blocked, full or unavailable storage leaves the in-memory upload usable", async (t) => {
  const note = syntheticNote();
  const rows = database();
  const session = tab();
  const denied = () => { throw new Error("denied"); };
  const unavailable = voiceRecovery(sender, rows, denied);
  assert.equal(await unavailable.save(note), false);
  assert.equal(await unavailable.load(), undefined);
  assert.equal(await voiceRecovery(sender, { ...rows, put: async () => denied() }, () => session).save(note), false);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const blocked = voiceRecovery(sender, { ...rows, put: () => new Promise(() => {}) }, () => session);
  const pending = blocked.save(note);
  t.mock.timers.tick(2500);
  assert.equal(await pending, false);
  assert.equal(await uploadVoiceNote(note, new AbortController(), async () => ({ report: { id: 8 } })), 8);
});

test("a slow recovery read protects the original pointer until retry or explicit discard", async (t) => {
  const rows = database();
  const session = tab();
  const original = syntheticNote();
  const recovery = voiceRecovery(sender, rows, () => session);
  assert.ok(await recovery.save(original));
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let finish!: () => void;
  const slow = voiceRecovery(sender, { ...rows, get: async () => {
    await new Promise<void>((resolve) => { finish = resolve; });
    return undefined;
  } }, () => session);
  const loading = slow.load();
  t.mock.timers.tick(2501);
  assert.deepEqual(await loading, { pendingId: original.draft.id });
  assert.equal(await recovery.save(syntheticNote()), false);
  finish();
  const retry = await recovery.load();
  assert.ok(retry && "draft" in retry && retry.draft.id === original.draft.id);
  const denied = voiceRecovery(sender, { ...rows, get: async () => { throw new Error("blocked"); } }, () => session);
  assert.deepEqual(await denied.load(), { pendingId: original.draft.id });
  denied.remove(original.draft.id);
  assert.equal(await recovery.load(), undefined);
  assert.ok(await recovery.save(syntheticNote()));
});

test("a newly opened tab drops inherited pointers without deleting the original tab's draft", async () => {
  const rows = database();
  const session = tab({ unrelated: "keep" });
  const original = voiceRecovery(sender, rows, () => session);
  assert.ok(await original.save(syntheticNote()));
  const copy = tab(JSON.parse(JSON.stringify(session)));
  startVoiceSession("navigate", copy);
  assert.equal(copy.getItem("unrelated"), "keep");
  assert.equal(await voiceRecovery(sender, rows, () => copy).load(), undefined);
  startVoiceSession("reload", session);
  const restored = await original.load();
  assert.ok(restored && "draft" in restored);
});
