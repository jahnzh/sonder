import { test } from "node:test";
import assert from "node:assert/strict";
import { fadeTarget, fadeWindow, SleepFade } from "../src/sleep-fade";

const close = (actual: number, expected: number) => assert.ok(Math.abs(actual - expected) < 0.00001, `${actual} != ${expected}`);

test("a thirty-second fade and a short timer both start at the intended volume", () => {
  assert.equal(fadeWindow(300), 30);
  assert.equal(fadeWindow(10), 10);
  assert.equal(fadeTarget(10, fadeWindow(10)), 1);
  assert.equal(fadeTarget(5, fadeWindow(10)), 0.5);
  assert.equal(fadeTarget(0, 30), 0);
});

test("the fade respects volume changes and ramps back after cancellation or extension", () => {
  const audio = { volume: 0.8, paused: false };
  const fade = new SleepFade(audio);
  fade.update(1, 0);
  fade.update(0.5, 500);
  close(audio.volume, 0.4);
  audio.volume = 0.6; // The listener changes the element's intended volume while the fade runs.
  fade.update(0.5, 600);
  close(audio.volume, 0.3);
  assert.equal(fade.update(1, 700), true);
  close(audio.volume, 0.42);
  assert.equal(fade.update(1, 1000), false);
  close(audio.volume, 0.6);
});

test("pause, resume, expiry and zero volume never leave the element muted", () => {
  const audio = { volume: 0.7, paused: false };
  const fade = new SleepFade(audio);
  fade.update(1, 0);
  fade.update(0.2, 500);
  close(audio.volume, 0.14);
  audio.paused = true;
  fade.update(0.1, 600);
  close(audio.volume, 0.07);
  fade.update(1, 700); // Expiry pauses first, then restores the full level silently.
  close(audio.volume, 0.7);
  audio.paused = false;
  fade.update(1, 800);
  close(audio.volume, 0.7);
  audio.volume = 0;
  fade.update(0.5, 1300);
  fade.restore();
  close(audio.volume, 0);
});
