// Android 15 (targetSdk 35) draws the app edge-to-edge and Android's WebView reports
// env(safe-area-inset-*) as 0, so the native app must keep the WebView out from under the
// system bars itself, on Sonder's dark background. PageInsetsTest in android/ measures it.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import config from "../capacitor.config";

const res = (path: string) => readFileSync(new URL(`../android/app/src/main/res/${path}`, import.meta.url), "utf8");

test("the app makes the room for the system bars and the keyboard once, itself", () => {
  assert.equal(config.android?.adjustMarginsForEdgeToEdge, "disable");
  const activity = readFileSync(new URL("../android/app/src/main/java/no/pecori/sonder/MainActivity.java", import.meta.url), "utf8");
  assert.match(activity, /PageInsets\.install\(/);
  assert.match(readFileSync(new URL("../android/variables.gradle", import.meta.url), "utf8"), /targetSdkVersion = 35/);
});

test("the system bars sit on Sonder's dark background", () => {
  assert.match(res("values/colors.xml"), /<color name="sonder_background">#101510<\/color>/);
  const theme = res("values/styles.xml").match(/<style name="AppTheme.NoActionBar"[\s\S]*?<\/style>/)?.[0] ?? "";
  assert.match(theme, /android:windowBackground">@color\/sonder_background</);
  assert.equal(config.plugins?.StatusBar?.backgroundColor, "#101510");
});
