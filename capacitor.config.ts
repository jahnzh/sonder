import type { CapacitorConfig } from "@capacitor/cli";

const config: CapacitorConfig = {
  appId: "no.pecori.sonder",
  appName: "Sonder",
  webDir: "dist",
  server: {
    androidScheme: "https",
  },
  android: {
    // Android 15 (targetSdk 35) forces edge-to-edge. The app keeps the page clear of the system bars, the cutout and
    // the keyboard itself, on every version (PageInsets.java); the bars show the window background (#101510,
    // styles.xml) behind them. Capacitor's own margins leave out the keyboard and every version before 15.
    adjustMarginsForEdgeToEdge: "disable",
  },
  plugins: {
    StatusBar: {
      style: "DARK",
      backgroundColor: "#101510",
    },
  },
};

export default config;
