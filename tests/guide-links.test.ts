import { test } from "node:test";
import assert from "node:assert/strict";
import { findLinkedEntities, segmentLinkedText, type EntityLinkCandidate } from "../src/guide-links.ts";

test("findLinkedEntities and segmentLinkedText link other entities, preserve possessives and boundaries, and never self-link (#955)", () => {
  const candidates: EntityLinkCandidate[] = [
    { id: "ge_vrah", canonicalName: "Vrah", names: ["Vrah the Mantis"], latestOrdinal: 100 },
    { id: "ge_carl", canonicalName: "Carl", names: ["Crawler Carl"], latestOrdinal: 120 },
    { id: "ge_future", canonicalName: "Future Hunter", names: [], latestOrdinal: 110 },
    { id: "ge_hunter", canonicalName: "Hunter", names: [], latestOrdinal: 90 },
    { id: "ge_mantis", canonicalName: "Mantis", names: [], latestOrdinal: 80 },
  ];

  const text =
    "Future Hunter claims Vrah cannot hunt Carl for three days unless Future Hunter's group fails, while Carly and Vrah the Mantis watch.";
  const linked = findLinkedEntities("ge_vrah", ["Vrah", "Vrah the Mantis"], [text], candidates);

  // Vrah (self) and Mantis (only inside Vrah's own alias) and Hunter (sub-match of Future Hunter) are excluded.
  assert.deepEqual(linked, [
    { id: "ge_carl", canonicalName: "Carl", surfaces: ["Carl"] },
    { id: "ge_future", canonicalName: "Future Hunter", surfaces: ["Future Hunter"] },
  ]);

  const segments = segmentLinkedText(text, linked, ["Vrah", "Vrah the Mantis"]);
  const entities = segments.filter((segment) => segment.type === "entity");
  assert.deepEqual(entities, [
    { type: "entity", text: "Future Hunter", entryId: "ge_future", canonicalName: "Future Hunter" },
    { type: "entity", text: "Carl", entryId: "ge_carl", canonicalName: "Carl" },
    { type: "entity", text: "Future Hunter", entryId: "ge_future", canonicalName: "Future Hunter" },
  ]);
  // Rejoining every segment reproduces the exact original string (including "'s" and "Carly" untouched).
  assert.equal(segments.map((segment) => segment.text).join(""), text);
});

test("findLinkedEntities disambiguates shared names by canonical name first, then latest mention ordinal", () => {
  const candidates: EntityLinkCandidate[] = [
    { id: "ge_alias_holder", canonicalName: "The Crown", names: ["Donut"], latestOrdinal: 500 },
    { id: "ge_canonical", canonicalName: "Donut", names: [], latestOrdinal: 10 },
    { id: "ge_old_bob", canonicalName: "Bob", names: [], latestOrdinal: 20 },
    { id: "ge_new_bob", canonicalName: "Bob", names: [], latestOrdinal: 80 },
  ];
  const linked = findLinkedEntities("ge_self", ["Self"], ["Donut argued with Bob."], candidates);
  assert.deepEqual(linked, [
    { id: "ge_new_bob", canonicalName: "Bob", surfaces: ["Bob"] },
    { id: "ge_canonical", canonicalName: "Donut", surfaces: ["Donut"] },
  ]);
});

test("findLinkedEntities matches global aliases and keeps the exact surface in the prose", () => {
  const candidates: EntityLinkCandidate[] = [
    { id: "ge_katia", canonicalName: "Katia", names: ["Kat"], latestOrdinal: 40 },
  ];
  const linked = findLinkedEntities("ge_carl", ["Carl"], ["Kat ran down the stairs."], candidates);
  assert.deepEqual(linked, [{ id: "ge_katia", canonicalName: "Katia", surfaces: ["Kat"] }]);
  assert.deepEqual(segmentLinkedText("Kat ran down the stairs.", linked, ["Carl"]), [
    { type: "entity", text: "Kat", entryId: "ge_katia", canonicalName: "Katia" },
    { type: "text", text: " ran down the stairs." },
  ]);
});

test("an entry's own name is never a link, but a longer name that holds it is", () => {
  const candidates: EntityLinkCandidate[] = [
    { id: "ge_court", canonicalName: "Royal Court of Princess Donut", names: [], latestOrdinal: 60 },
    { id: "ge_future", canonicalName: "Future Hunter", names: [], latestOrdinal: 50 },
  ];
  const text = "Princess Donut founded the Royal Court of Princess Donut, and Donut leads it.";
  const own = ["Donut", "Princess Donut"];
  const linked = findLinkedEntities("ge_donut", own, [text], candidates);
  assert.deepEqual(linked, [{ id: "ge_court", canonicalName: "Royal Court of Princess Donut", surfaces: ["Royal Court of Princess Donut"] }]);
  assert.deepEqual(segmentLinkedText(text, linked, own), [
    { type: "text", text: "Princess Donut founded the " },
    { type: "entity", text: "Royal Court of Princess Donut", entryId: "ge_court", canonicalName: "Royal Court of Princess Donut" },
    { type: "text", text: ", and Donut leads it." },
  ]);

  const hunter = findLinkedEntities("ge_hunter", ["Hunter"], ["Hunter answers to Future Hunter."], candidates);
  assert.deepEqual(hunter, [{ id: "ge_future", canonicalName: "Future Hunter", surfaces: ["Future Hunter"] }]);
  assert.deepEqual(segmentLinkedText("Hunter answers to Future Hunter.", hunter, ["Hunter"]).filter((segment) => segment.type === "entity"), [
    { type: "entity", text: "Future Hunter", entryId: "ge_future", canonicalName: "Future Hunter" },
  ]);
});

test("a one-word name written with a capital is linked only where the text has the capital", () => {
  const candidates: EntityLinkCandidate[] = [
    { id: "ge_will", canonicalName: "Will", names: [], latestOrdinal: 10 },
    { id: "ge_room", canonicalName: "Safe Room", names: [], latestOrdinal: 20 },
    { id: "ge_bopca", canonicalName: "bopca", names: [], latestOrdinal: 30 },
  ];
  const text = "He will not say whether Will or WILL knew of the safe room. Bopca traders will wait.";
  const linked = findLinkedEntities("ge_carl", ["Carl"], [text], candidates);
  assert.deepEqual(linked, [
    { id: "ge_bopca", canonicalName: "bopca", surfaces: ["bopca"] },
    { id: "ge_room", canonicalName: "Safe Room", surfaces: ["Safe Room"] },
    { id: "ge_will", canonicalName: "Will", surfaces: ["Will"] },
  ]);
  assert.deepEqual(segmentLinkedText(text, linked, ["Carl"]).filter((segment) => segment.type === "entity").map((segment) => segment.text), ["Will", "WILL", "safe room", "Bopca"]);
  // A name found only in small letters is no name of the entry at all.
  assert.deepEqual(findLinkedEntities("ge_carl", ["Carl"], ["They will wait."], candidates), []);
});

test("an entry's texts are cut with its one list of links, and the same list under other own names is cut anew", () => {
  const linked = [{ id: "ge_katia", canonicalName: "Katia", surfaces: ["Katia", "Kat"] }];
  const text = "Kat and Katia met Kat.";
  const names = (own: string[]) => segmentLinkedText(text, linked, own).filter((segment) => segment.type === "entity").map((segment) => segment.text);
  assert.deepEqual(names(["Carl"]), ["Kat", "Katia", "Kat"]);
  assert.deepEqual(names(["Carl"]), ["Kat", "Katia", "Kat"], "the list made ready once gives the same links again");
  // Read as the entry whose own name is Kat, "Kat" holds its place and is no link.
  assert.deepEqual(names(["Kat"]), ["Katia"]);
  assert.deepEqual(names(["Carl"]), ["Kat", "Katia", "Kat"]);
});
