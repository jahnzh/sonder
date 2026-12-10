// A MyAnonamouse torrent for VIP members only (#973): MAM marks it `vip` and answers an account that is not a VIP
// member no download link for it. Its row is listed with the fact, the add refuses it with the reason before anything
// is started, and the series search leaves it out. A fake MAM answers the recorded search; nothing else is asked.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "./temp-dir.ts";

const temp = tempDir("sonder-mam-vip-only-");
process.env.DATA_DIR = join(temp, "db");
process.env.MEDIA_ROOT = join(temp, "media");
process.env.REQUIRE_MEDIA_MOUNT = "false";
process.env.NODE_ENV = "test";
process.env.APP_PASSWORD = "admin-password";
delete process.env.TRANSMISSION_RPC_URL;

const original = globalThis.fetch;
globalThis.fetch = async (input) => {
  throw new Error(`Unexpected external request: ${String(input)}`);
};

const { createApp } = await import("../server/app.ts");
const { db, sqlite } = await import("../server/db.ts");
const s = await import("../server/schema.ts");
const { encrypt } = await import("../server/security.ts");
const { MAM_ENDPOINTS, MAM_VIP_ONLY, createMamClient, setMamClient } = await import("../server/sources/myanonamouse.ts");
const { mamSeriesSearch } = await import("../server/series-audio.ts");

const SEARCH = readFileSync(new URL("./fixtures/myanonamouse/audio-search.json", import.meta.url), "utf8");
/** The two rows the recorded search marks `vip: 1` and answers no `dl` for. */
const VIP = [1222742, 1274210];
const asked: URL[] = [];
setMamClient(
  createMamClient({
    fetch: async (input) => {
      const url = new URL(input);
      asked.push(url);
      if (!url.href.startsWith(MAM_ENDPOINTS.search.url)) throw new Error(`Not the search: ${url}`);
      return new Response(SEARCH, { headers: { "content-type": "application/json" } });
    },
    session: () => "a-session-of-twenty-chars",
  }),
);
db.insert(s.settings).values({ key: "mam", value: encrypt("a-session-of-twenty-chars") }).run();
db.insert(s.works).values({ id: "work-dcc", title: "Dungeon Crawler Carl", author: "Matt Dinniman", description: "", genre: "", year: 2020 }).run();

const app = await createApp({ background: { manual: true } });
after(async () => {
  setMamClient(null);
  globalThis.fetch = original;
  await app.close();
  sqlite.close();
});
const login = await app.inject({ method: "POST", url: "/api/auth/login", payload: { password: "admin-password" } });
const cookies = { sonder_session: login.cookies[0].value };
const add = (id: number) => app.inject({ method: "POST", url: "/api/discover/mam/add", cookies, payload: { id: `mam-${id}`, workId: "work-dcc" } });
const refusedAsVipOnly = (response: Awaited<ReturnType<typeof add>>) => {
  assert.equal(response.statusCode, 409, response.body);
  assert.equal(response.json().error, MAM_VIP_ONLY);
  assert.equal(db.select().from(s.acquisitions).all().length, 0);
};

test("the add of a torrent for VIP members only is refused with the reason, and nothing is started", async () => {
  // Not listed by a recent search: MAM is asked for the torrent by its id (one search), never for its file.
  refusedAsVipOnly(await add(VIP[1]));
  assert.equal(asked.length, 1);
  assert.equal(asked[0].searchParams.get("tor[id]"), String(VIP[1]));
});

test("the Get audiobook sheet's search lists such a row with the fact; its add asks MAM nothing more", async () => {
  asked.length = 0;
  const found = await app.inject({ method: "GET", url: "/api/discover/mam/releases?q=Dungeon%20Crawler%20Carl", cookies });
  assert.equal(found.statusCode, 200, found.body);
  const rows = found.json().results as { id: string; vipOnly?: boolean }[];
  assert.equal(rows.length, 8);
  assert.deepEqual(rows.filter((row) => row.vipOnly).map((row) => row.id), VIP.map((id) => `mam-${id}`));
  refusedAsVipOnly(await add(VIP[0]));
  assert.equal(asked.length, 1);
});

test("the series search never reads such a row: it is no candidate, so no search picks it", async () => {
  const ids = (await mamSeriesSearch("Dungeon Crawler Carl")).results.map((row) => row.id);
  assert.equal(ids.length, 6);
  for (const id of VIP) assert.equal(ids.includes(`mam-${id}`), false);
  assert.ok(ids.includes("mam-1097985"));
});
