import { useEffect, useState } from "react";
import { readStored, writeStored } from "../lib/stored.js";
import { QUICK_FILTERS, type QuickFilter } from "./timeline.js";

interface StoredChoice<T extends string> {
  key: string;
  read(): T;
}

const prefEvent = (key: string) => `amo:pref:${key}`;

function setChoice<T extends string>(choice: StoredChoice<T>, value: T): void {
  writeStored(choice.key, value);
  window.dispatchEvent(new Event(prefEvent(choice.key)));
}

function useChoice<T extends string>(choice: StoredChoice<T>): T {
  const [value, setValue] = useState(choice.read);
  useEffect(() => {
    const local = () => setValue(choice.read());
    const other = (e: StorageEvent) => (e.key === choice.key || e.key === null) && setValue(choice.read());
    window.addEventListener(prefEvent(choice.key), local);
    window.addEventListener("storage", other);
    return () => {
      window.removeEventListener(prefEvent(choice.key), local);
      window.removeEventListener("storage", other);
    };
  }, [choice]);
  return value;
}

/** The folder the board shows: "all", or a folder's key (timeline.folderOf). */
const FOLDER: StoredChoice<string> = { key: "amo.boardFolder", read: () => readStored("amo.boardFolder") || "all" };
export const setBoardFolder = (key: string): void => setChoice(FOLDER, key);
export const useBoardFolder = (): string => useChoice(FOLDER);

const FILTER: StoredChoice<QuickFilter> = {
  key: "amo.boardFilter",
  read: () => {
    const v = readStored("amo.boardFilter");
    return QUICK_FILTERS.find((f) => f === v) ?? "all";
  },
};
export const setBoardFilter = (filter: QuickFilter): void => setChoice(FILTER, filter);
export const useBoardFilter = (): QuickFilter => useChoice(FILTER);
