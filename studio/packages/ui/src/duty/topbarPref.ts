import { useSyncExternalStore } from "react";
import { readStored, writeStored } from "../lib/stored.js";

const KEY = "amo.dutyTopbarVisible";
const EVENT = "amo:duty-topbar-visible";

function subscribe(notify: () => void): () => void {
  window.addEventListener(EVENT, notify);
  window.addEventListener("storage", notify);
  return () => {
    window.removeEventListener(EVENT, notify);
    window.removeEventListener("storage", notify);
  };
}

export function useDutyTopbarVisible(): boolean {
  return useSyncExternalStore(subscribe, () => readStored(KEY) === "1");
}

export function setDutyTopbarVisible(visible: boolean): void {
  writeStored(KEY, visible ? "1" : null);
  window.dispatchEvent(new Event(EVENT));
}
