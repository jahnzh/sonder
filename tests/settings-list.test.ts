import { test } from "node:test";
import assert from "node:assert/strict";
import { appValue, connectionsValue, nativeVersionLine, serverName, settingsList, storageValue, themeName, type SettingsListInput } from "../src/settings-list.ts";

const base: SettingsListInput = {
  user: { username: "jahn", role: "admin" },
  settings: { torboxConfigured: true, prowlarrConfigured: false },
  appearance: { preset: "forest", colors: {} },
  speed: 1.2,
  accounts: 3,
  installed: true,
};
const rows = (input: SettingsListInput) =>
  settingsList(input).map((group) => [group.caption, group.rows.map((row) => `${row.page}|${row.label}|${row.value}`)]);

test("the administrator's list: Personal, Server and This device, each row with its value (board Settings.dc.html)", () => {
  assert.deepEqual(rows(base), [
    ["Personal", ["account|Account|jahn · Admin", "appearance|Appearance|Forest", "playback|Playback|1.2×", "feedback|Feedback|"]],
    ["Server", ["connections|Connections|TorBox", "users|Users|3 accounts", "library|Library and storage|"]],
    ["This device", ["app|App|Installed"]],
  ]);
});

test("someone who is not the administrator: no Connections since Hardcover went, and no Server group (#721 part d)", () => {
  const list = rows({ ...base, user: { username: "reader", role: "user" }, accounts: null, installed: false });
  assert.deepEqual(list, [
    ["Personal", ["account|Account|reader · User", "appearance|Appearance|Forest", "playback|Playback|1.2×", "feedback|Feedback|"]],
    ["This device", ["app|App|Install"]],
  ]);
});

test("row values: theme with custom colours, one account, nothing connected, the drive's free space", () => {
  assert.equal(themeName({ preset: "charcoal", colors: {} }), "Charcoal");
  assert.equal(themeName({ preset: "forest", colors: { text: "#ffffff" } }), "Custom colours");
  assert.equal(rows({ ...base, accounts: 1 })[1][1][1], "users|Users|1 account");
  assert.equal(rows({ ...base, accounts: null })[1][1][1], "users|Users|");
  assert.equal(connectionsValue(null), "");
  assert.equal(connectionsValue({ torboxConfigured: false, prowlarrConfigured: true }), "Prowlarr");
  assert.equal(connectionsValue({ torboxConfigured: false }), "Not connected");
  assert.equal(storageValue({ ...base.settings!, storage: { connected: true, usedBytes: 1e12, totalBytes: 4e12 } }), "3 TB free");
  assert.equal(storageValue({ ...base.settings!, storage: { connected: false, usedBytes: null, totalBytes: null } }), "Not connected");
  assert.equal(storageValue({ ...base.settings!, storage: null }), "");
  assert.equal(storageValue(base.settings), "");
});

test("the Android app's list: App shows the app's version, never Install (ADR 0028)", () => {
  assert.deepEqual(rows({ ...base, installed: false, native: true, nativeVersion: "1.0 (3)" })[2], ["This device", ["app|App|1.0 (3)"]]);
  assert.deepEqual(rows({ ...base, installed: false, native: true, nativeVersion: null })[2], ["This device", ["app|App|"]]);
  assert.equal(appValue({ installed: false, native: false }), "Install");
  assert.equal(appValue({ installed: true }), "Installed");
});

test("the Android app's version line and server name", () => {
  assert.equal(nativeVersionLine({ version: "1.0", build: "3" }), "1.0 (3)");
  assert.equal(nativeVersionLine({ version: "1.0", build: "1.0" }), "1.0");
  assert.equal(nativeVersionLine({ version: " 1.2 ", build: "" }), "1.2");
  assert.equal(nativeVersionLine({ version: "", build: "7" }), "7");
  assert.equal(serverName("https://sonder.pecori.no"), "sonder.pecori.no");
  assert.equal(serverName("http://192.168.1.10:3001"), "http://192.168.1.10:3001");
});
