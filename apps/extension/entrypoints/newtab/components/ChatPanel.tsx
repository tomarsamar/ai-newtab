import { useEffect, useRef, useState } from "react";
import type { HomepageModel } from "@homepage/agent-core";
import { clearTranscript, loadTranscript, saveTranscript, sendChat, type ChatTurn } from "@/lib/chat";
import { addMemory, removeMemory, syncMemories } from "@/lib/memory";
import { loadHomepage } from "@/lib/storage";
import { btn } from "./ui";

/**
 * A chat drawer over the homepage. The conversation and the memory list both
 * persist: the transcript in this browser, memories in the Google Doc when one
 * is connected (and in this browser either way).
 */
export function ChatPanel({
  apiKey,
  model,
  standingInstructions,
  docConnected,
}: {
  apiKey: string;
  model: HomepageModel;
  standingInstructions: string;
  docConnected: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [turns, setTurns] = useState<ChatTurn[]>([]);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [memories, setMemories] = useState<string[]>([]);
  const [memoryNote, setMemoryNote] = useState<string | null>(null);
  const [showMemory, setShowMemory] = useState(false);
  const [memoryDraft, setMemoryDraft] = useState("");
  const abortRef = useRef<AbortController | null>(null);
  const endRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    void loadTranscript().then(setTurns);
  }, []);

  // Pull memories from the doc each time the panel opens, so edits made in the doc show up.
  useEffect(() => {
    if (!open) return;
    void syncMemories().then((r) => {
      setMemories(r.items);
      setMemoryNote(r.error ? `Couldn't read the Google Doc (${r.error}); showing the copy in this browser.` : null);
    });
  }, [open, docConnected]);

  useEffect(() => {
    endRef.current?.scrollIntoView({ block: "end" });
  }, [turns, open]);

  async function send() {
    const message = draft.trim();
    if (!message || busy) return;
    setDraft("");
    setError(null);
    setBusy(true);
    const history = turns;
    let live: ChatTurn[] = [...history, { role: "user", text: message }, { role: "assistant", text: "" }];
    setTurns(live);
    const controller = new AbortController();
    abortRef.current = controller;
    const update = (fn: (last: ChatTurn) => ChatTurn) => {
      live = [...live.slice(0, -1), fn(live[live.length - 1])];
      setTurns(live);
    };
    try {
      const homepage = await loadHomepage();
      const result = await sendChat({
        apiKey,
        model,
        history,
        message,
        memories,
        homepageCode: homepage?.code,
        standingInstructions,
        signal: controller.signal,
        onText: (delta) => update((last) => ({ ...last, text: last.text + delta })),
        onMemoryChange: (items) => setMemories(items),
      });
      update((last) => ({ ...last, text: result.text || last.text.trim(), notes: result.notes }));
    } catch (e) {
      const aborted = controller.signal.aborted;
      if (!aborted) setError(e instanceof Error ? e.message : String(e));
      // Keep whatever streamed; drop an empty assistant bubble.
      if (!live[live.length - 1].text.trim()) live = live.slice(0, -1);
      setTurns(live);
    } finally {
      abortRef.current = null;
      setBusy(false);
      await saveTranscript(live);
    }
  }

  async function addManual() {
    const text = memoryDraft.trim();
    if (!text) return;
    setMemoryDraft("");
    const r = await addMemory(text);
    setMemories(r.items);
    setMemoryNote(r.error ? `Saved in this browser only: ${r.error}` : null);
  }

  async function forget(text: string) {
    const r = await removeMemory(text);
    setMemories(r.items);
    setMemoryNote(r.error ? `Removed here, but the Google Doc wasn't updated: ${r.error}` : null);
  }

  if (!open) {
    return (
      <button
        style={{ ...btn, position: "fixed", right: 20, bottom: 20, zIndex: 999, borderRadius: 24, padding: "10px 18px", boxShadow: "0 4px 14px rgba(0,0,0,0.2)" }}
        onClick={() => setOpen(true)}
        title="Chat with your tab"
      >
        💬 Chat
      </button>
    );
  }

  const small = { fontSize: 12, color: "#777" } as const;
  return (
    <div
      style={{
        position: "fixed",
        top: 0,
        right: 0,
        bottom: 0,
        width: "min(420px, 100vw)",
        zIndex: 1001,
        background: "white",
        boxShadow: "-6px 0 24px rgba(0,0,0,0.18)",
        display: "flex",
        flexDirection: "column",
        fontFamily: "system-ui, sans-serif",
        color: "#222",
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "12px 14px", borderBottom: "1px solid #eee" }}>
        <b style={{ flex: 1 }}>Chat with your tab</b>
        <button
          style={{ ...btn, padding: "4px 10px", background: showMemory ? "#333" : "#eee", color: showMemory ? "white" : "#333" }}
          onClick={() => setShowMemory((v) => !v)}
          title="What the tab remembers about you"
        >
          🧠 Memory ({memories.length})
        </button>
        <button
          style={{ ...btn, padding: "4px 10px", background: "#eee", color: "#333" }}
          onClick={async () => {
            await clearTranscript();
            setTurns([]);
          }}
          disabled={busy}
          title="Start a new conversation (memory is kept)"
        >
          New
        </button>
        <button
          onClick={() => setOpen(false)}
          style={{ background: "transparent", border: "none", fontSize: 18, cursor: "pointer", color: "#555" }}
          title="Close"
        >
          ✕
        </button>
      </div>

      {showMemory && (
        <div style={{ padding: "10px 14px", borderBottom: "1px solid #eee", background: "#fafafa", maxHeight: "40vh", overflowY: "auto" }}>
          <div style={small}>
            {docConnected
              ? "Saved to the Memory section (or tab) of your Google Doc or Sheet. Edits you make there show up here."
              : "Saved in this browser. Connect your Google Doc or Sheet in Settings to keep it there too."}{" "}
            The daily build reads these too.
          </div>
          {memories.length === 0 && <div style={{ ...small, marginTop: 8 }}>Nothing yet. Tell the chat “remember that…”.</div>}
          <ul style={{ margin: "8px 0", paddingLeft: 18 }}>
            {memories.map((m) => (
              <li key={m} style={{ fontSize: 13, margin: "4px 0" }}>
                {m}{" "}
                <button
                  onClick={() => void forget(m)}
                  style={{ background: "transparent", border: "none", color: "#a02620", cursor: "pointer", fontSize: 12 }}
                  title="Forget this"
                >
                  ✕
                </button>
              </li>
            ))}
          </ul>
          <div style={{ display: "flex", gap: 6 }}>
            <input
              value={memoryDraft}
              onChange={(e) => setMemoryDraft(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && void addManual()}
              placeholder="Add a memory"
              style={{ flex: 1, padding: 6, fontSize: 13, border: "1px solid #ddd", borderRadius: 4 }}
            />
            <button style={{ ...btn, padding: "4px 10px" }} onClick={() => void addManual()}>
              Add
            </button>
          </div>
        </div>
      )}
      {memoryNote && <div style={{ ...small, color: "#a06000", padding: "6px 14px" }}>{memoryNote}</div>}

      <div style={{ flex: 1, overflowY: "auto", padding: 14 }}>
        {turns.length === 0 && (
          <div style={{ ...small, fontSize: 13, lineHeight: 1.6 }}>
            Ask about today's homepage, or tell it something to remember. For example: “Summarize the top three
            stories”, or “Remember that I prefer protein-heavy recipes”.
          </div>
        )}
        {turns.map((t, i) => (
          <div key={i} style={{ display: "flex", justifyContent: t.role === "user" ? "flex-end" : "flex-start", margin: "8px 0" }}>
            <div
              style={{
                maxWidth: "85%",
                padding: "8px 12px",
                borderRadius: 12,
                background: t.role === "user" ? "#0066cc" : "#f1f1f1",
                color: t.role === "user" ? "white" : "#222",
                whiteSpace: "pre-wrap",
                fontSize: 14,
                lineHeight: 1.5,
              }}
            >
              {t.text || (busy && i === turns.length - 1 ? "…" : "")}
              {t.notes?.map((n) => (
                <div key={n} style={{ fontSize: 12, color: "#2a7a3a", marginTop: 6 }}>
                  🧠 {n}
                </div>
              ))}
            </div>
          </div>
        ))}
        {error && <div style={{ color: "#a02620", fontSize: 13 }}>{error}</div>}
        <div ref={endRef} />
      </div>

      <div style={{ display: "flex", gap: 8, padding: 12, borderTop: "1px solid #eee" }}>
        <textarea
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              void send();
            }
          }}
          placeholder="Message your tab…"
          rows={2}
          autoFocus
          style={{ flex: 1, resize: "none", padding: 8, fontSize: 14, border: "1px solid #ddd", borderRadius: 6, fontFamily: "inherit" }}
        />
        {busy ? (
          <button style={{ ...btn, background: "#555" }} onClick={() => abortRef.current?.abort()}>
            Stop
          </button>
        ) : (
          <button style={{ ...btn, opacity: draft.trim() ? 1 : 0.5 }} onClick={() => void send()} disabled={!draft.trim()}>
            Send
          </button>
        )}
      </div>
    </div>
  );
}
