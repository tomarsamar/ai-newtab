import Anthropic from "@anthropic-ai/sdk";
import type { HomepageModel } from "@homepage/agent-core";
import { extensionStore } from "./storage";
import { addMemory, memoryPromptBlock, removeMemory } from "./memory";

/**
 * Chat with the tab: a plain Messages API conversation on the user's own key,
 * with today's homepage and the user's memories as context, and two tools the
 * model uses to change the memories.
 */

export interface ChatTurn {
  role: "user" | "assistant";
  text: string;
  /** Memory changes made during this assistant turn, shown under the reply. */
  notes?: string[];
}

export const CHAT_KEY = "chatTranscript";
/** Turns kept on disk and resent as history. Older ones scroll off. */
const MAX_TURNS = 40;

export async function loadTranscript(): Promise<ChatTurn[]> {
  return (await extensionStore.get<ChatTurn[]>(CHAT_KEY)) ?? [];
}

export async function saveTranscript(turns: ChatTurn[]): Promise<void> {
  await extensionStore.set(CHAT_KEY, turns.slice(-MAX_TURNS));
}

export async function clearTranscript(): Promise<void> {
  await extensionStore.remove(CHAT_KEY);
}

const TOOLS: Anthropic.Tool[] = [
  {
    name: "remember",
    description:
      "Save one durable fact about the user to their persistent memory (a list they can also edit). " +
      "Use it when the user asks you to remember something, or states a lasting preference, routine, or fact " +
      "about themselves that would help future chats and their daily homepage. Write it as a short, " +
      "self-contained sentence in the third person (e.g. 'Plays tennis three times a week'). " +
      "Do not save one-off requests, secrets, or passwords.",
    input_schema: {
      type: "object",
      properties: { fact: { type: "string", description: "The fact to remember, one short sentence." } },
      required: ["fact"],
      additionalProperties: false,
    },
    strict: true,
  },
  {
    name: "forget",
    description:
      "Remove one fact from the user's persistent memory. Pass the fact exactly as it appears in the memory list.",
    input_schema: {
      type: "object",
      properties: { fact: { type: "string", description: "The memory to remove, copied exactly from the list." } },
      required: ["fact"],
      additionalProperties: false,
    },
    strict: true,
  },
];

/** Homepages are small, but keep a runaway build from swamping the chat. */
const MAX_HOMEPAGE_CHARS = 150_000;

function systemPrompt(homepageCode: string | undefined, standing: string): Anthropic.TextBlockParam[] {
  const base = [
    "You are the assistant built into the user's AI new-tab page. The page is rebuilt each morning from what " +
      "they browse. Answer conversationally and briefly; use Markdown sparingly.",
    "You have a persistent memory of the user, listed in a system message before their latest message. " +
      "Use the remember and forget tools to keep it accurate; say in a few words when you've changed it.",
    standing.trim() ? `The user's standing instructions for their homepage:\n${standing.trim()}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
  const blocks: Anthropic.TextBlockParam[] = [{ type: "text", text: base }];
  if (homepageCode) {
    const code =
      homepageCode.length > MAX_HOMEPAGE_CHARS
        ? `${homepageCode.slice(0, MAX_HOMEPAGE_CHARS)}\n/* …homepage source cut here for length… */`
        : homepageCode;
    blocks.push({
      type: "text",
      text:
        "Today's homepage, as the React source the build wrote. The headlines, links and items in it are what " +
        "the user sees right now; refer to them when they ask about 'my tab' or 'today's news'.\n\n" +
        code,
    });
  }
  // The system prompt is stable across turns, so cache it.
  blocks[blocks.length - 1] = { ...blocks[blocks.length - 1], cache_control: { type: "ephemeral" } };
  return blocks;
}

export interface SendOptions {
  apiKey: string;
  model: HomepageModel;
  history: ChatTurn[];
  message: string;
  memories: string[];
  homepageCode?: string;
  standingInstructions: string;
  signal?: AbortSignal;
  onText: (delta: string) => void;
  onMemoryChange: (items: string[], note: string) => void;
}

/** Run one user turn, including any memory tool calls. Returns the final reply text and notes. */
export async function sendChat(opts: SendOptions): Promise<{ text: string; notes: string[] }> {
  const client = new Anthropic({ apiKey: opts.apiKey, dangerouslyAllowBrowser: true });
  let memories = opts.memories;

  // Earlier turns go back as plain text; only this turn's tool loop carries full content blocks.
  const messages: Anthropic.MessageParam[] = opts.history
    .filter((t) => t.text.trim())
    .map((t) => ({ role: t.role, content: t.text }));
  messages.push({ role: "user", content: opts.message });
  // Memories change from turn to turn, so they ride in a mid-conversation system
  // message after the user's message instead of invalidating the cached system prompt.
  messages.push({
    role: "system",
    content: memoryPromptBlock(memories) || "The user's memory is empty so far.",
  } as unknown as Anthropic.MessageParam);

  const notes: string[] = [];
  let reply = "";

  for (let round = 0; round < 6; round++) {
    const stream = client.messages.stream(
      {
        model: opts.model,
        max_tokens: 8000,
        output_config: { effort: "low" },
        system: systemPrompt(opts.homepageCode, opts.standingInstructions),
        tools: TOOLS,
        messages,
      },
      { signal: opts.signal },
    );
    stream.on("text", (delta) => {
      reply += delta;
      opts.onText(delta);
    });
    const msg = await stream.finalMessage();

    if (msg.stop_reason === "refusal") {
      const t = "\n\n_(The model declined to answer that.)_";
      reply += t;
      opts.onText(t);
      break;
    }
    if (msg.stop_reason !== "tool_use") break;

    messages.push({ role: "assistant", content: msg.content });
    const results: Anthropic.ToolResultBlockParam[] = [];
    for (const block of msg.content) {
      if (block.type !== "tool_use") continue;
      const input = block.input as { fact?: unknown };
      const fact = typeof input?.fact === "string" ? input.fact.trim() : "";
      if (!fact) {
        results.push({ type: "tool_result", tool_use_id: block.id, content: "Missing 'fact'.", is_error: true });
        continue;
      }
      if (block.name === "remember") {
        const r = await addMemory(fact);
        memories = r.items;
        const note = `Remembered: ${fact}${r.error ? ` (saved in this browser only: ${r.error})` : ""}`;
        notes.push(note);
        opts.onMemoryChange(memories, note);
        results.push({
          type: "tool_result",
          tool_use_id: block.id,
          content: r.error ? `Saved locally, but saving to the watchlist store failed: ${r.error}` : "Saved.",
        });
      } else if (block.name === "forget") {
        const r = await removeMemory(fact);
        memories = r.items;
        if (r.removed) {
          const note = `Forgot: ${fact}${r.error ? ` (the watchlist store wasn't updated: ${r.error})` : ""}`;
          notes.push(note);
          opts.onMemoryChange(memories, note);
        }
        results.push({
          type: "tool_result",
          tool_use_id: block.id,
          content: r.removed ? (r.error ? `Removed locally; doc update failed: ${r.error}` : "Removed.") : "No memory matched that text exactly.",
          is_error: !r.removed,
        });
      } else {
        results.push({ type: "tool_result", tool_use_id: block.id, content: "Unknown tool.", is_error: true });
      }
    }
    messages.push({ role: "user", content: results });
    if (reply && !reply.endsWith("\n")) {
      reply += "\n\n";
      opts.onText("\n\n");
    }
  }

  return { text: reply.trim(), notes };
}
