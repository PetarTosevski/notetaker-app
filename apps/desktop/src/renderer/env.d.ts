import type { NotetakerBridge } from "../shared/bridge.js";

declare global {
  interface Window {
    notetaker: NotetakerBridge;
  }
}
