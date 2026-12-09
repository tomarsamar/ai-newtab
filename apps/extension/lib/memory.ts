import { extensionStore, loadSettings } from "./storage";
import { appendToDocSection, readDoc, removeFromDocSection, type DocScriptResult } from "./watchlist";

/**
 * Long-lived facts the user wants the tab to remember ("I play tennis on
 * Tuesdays", "skip cricket news"). They feed the chat panel and every homepage
 * build.
 *
 * The local copy in chrome.storage is always there; when a Google Doc script
 * URL is set, the doc's "Memory" section is the source of truth: it is pulled
 * on open (so edits made by hand in the doc win) and every change is written
 * through to it.
 */
export const MEMORY_KEY = "memories";
export const MEMORY_SECTION = "Memory";

/** Keep the prompt block bounded however long the doc grows. */
const MAX_MEMORIES_IN_PROMPT = 200;

export async function loadMemories(): Promise<string[]> {
  return (await extensionStore.get<string[]>(MEMORY_KEY)) ?? [];
}

async function saveMemories(items: string[]): Promise<void> {
  await extensionStore.set(MEMORY_KEY, items);
}

async function docScriptUrl(): Promise<string | undefined> {
  return (await loadSettings()).docScriptUrl.trim() || undefined;
}

function clean(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function failed(r: DocScriptResult): DocScriptResult {
  if (!r.ok) throw new Error(r.error ?? "The doc script reported an error.");
  return r;
}

/**
 * Pull the Memory section from the doc into the local copy. Returns the
 * memories and, when the doc couldn't be reached, why (local copy is used).
 */
export async function syncMemories(): Promise<{ items: string[]; error?: string; synced: boolean }> {
  const url = await docScriptUrl();
  if (!url) return { items: await loadMemories(), synced: false };
  try {
    const raw: unknown = failed(await readDoc(url, MEMORY_SECTION)).items;
    if (!Array.isArray(raw)) throw new Error("The Google Doc/Sheet script returned no items list");
    const items = raw.map((x) => clean(String(x))).filter(Boolean);
    await saveMemories(items);
    return { items, synced: true };
  } catch (e) {
    return { items: await loadMemories(), synced: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/** Remember a fact locally and in the doc. Returns the doc error, if any. */
export async function addMemory(text: string): Promise<{ items: string[]; error?: string }> {
  const fact = clean(text);
  const items = await loadMemories();
  if (!fact || items.some((m) => m.toLowerCase() === fact.toLowerCase())) return { items };
  const next = [...items, fact];
  await saveMemories(next);
  const url = await docScriptUrl();
  if (!url) return { items: next };
  try {
    failed(await appendToDocSection(url, MEMORY_SECTION, fact));
    return { items: next };
  } catch (e) {
    return { items: next, error: e instanceof Error ? e.message : String(e) };
  }
}

/** Forget a fact (exact match, case-insensitive) locally and in the doc. */
export async function removeMemory(text: string): Promise<{ items: string[]; removed: boolean; error?: string }> {
  const target = clean(text).toLowerCase();
  const items = await loadMemories();
  const hit = items.find((m) => m.toLowerCase() === target);
  if (!hit) return { items, removed: false };
  const next = items.filter((m) => m !== hit);
  await saveMemories(next);
  const url = await docScriptUrl();
  if (!url) return { items: next, removed: true };
  try {
    failed(await removeFromDocSection(url, MEMORY_SECTION, hit));
    return { items: next, removed: true };
  } catch (e) {
    return { items: next, removed: true, error: e instanceof Error ? e.message : String(e) };
  }
}

/** The block appended to prompts so chat and builds both see the memories. */
export function memoryPromptBlock(items: string[]): string {
  if (items.length === 0) return "";
  const shown = items.slice(-MAX_MEMORIES_IN_PROMPT);
  return `Things the user has asked you to remember about them (treat as standing context):\n${shown
    .map((m) => `- ${m}`)
    .join("\n")}`;
}
