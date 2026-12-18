import type { CapacitorConfig } from "@capacitor/cli";

const config: CapacitorConfig = {
  appId: "no.pecori.sonder",
  appName: "Sonder",
  webDir: "dist",
  server: {
    androidScheme: "https",
  },
  android: {
    // Android 15 (targetSdk 35) forces edge-to-edge: without this the WebView fills the screen
    // behind the status and navigation bars, and Android's WebView reports
    // env(safe-area-inset-*) as 0, so pages scroll under the clock and icons. "auto" sets the
    // WebView's margins to the system bar and cutout insets on Android 15+, and the bars show the
    // window background (#101510, styles.xml) behind them.
    adjustMarginsForEdgeToEdge: "auto",
  },
  plugins: {
    StatusBar: {
      style: "DARK",
      backgroundColor: "#101510",
    },
  },
};

export default config;
