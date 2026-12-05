import type { CapacitorConfig } from "@capacitor/cli";

const config: CapacitorConfig = {
  appId: "cn.hlhlawyer.lawlink.dialer",
  appName: "LawLink 外呼",
  webDir: "src/mobile/dialer",
  backgroundColor: "#F7F5F0",
  android: {
    allowMixedContent: false,
  },
  server: {
    androidScheme: "https",
  },
};

export default config;
