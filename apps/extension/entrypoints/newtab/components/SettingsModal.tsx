import { useState } from "react";
import { MODEL_CHOICES, normalizeBlockList, type HomepageModel } from "@homepage/agent-core";
import { appsScriptForLink, looksLikeDocScriptUrl, readDoc } from "@/lib/watchlist";
import { looksLikeApiKey, maskApiKey } from "./ApiKeySetup";
import { btn } from "./ui";

export function SettingsModal({
  initialPrompt,
  blockedSites,
  apiKey,
  docScriptUrl,
  model,
  onChangeModel,
  autoRebuild,
  onToggleAutoRebuild,
  onClose,
  onSave,
}: {
  initialPrompt: string;
  blockedSites: string[];
  apiKey: string;
  docScriptUrl: string;
  model: HomepageModel;
  onChangeModel: (next: HomepageModel) => void;
  autoRebuild: boolean;
  onToggleAutoRebuild: (next: boolean) => void;
  onClose: () => void;
  /** `newApiKey` is set only when the user entered a replacement key. */
  onSave: (prompt: string, blockedSites: string[], docScriptUrl: string, newApiKey?: string) => void;
}) {
  const [draft, setDraft] = useState(initialPrompt);
  const [blockedDraft, setBlockedDraft] = useState(blockedSites.join("\n"));
  const [keyDraft, setKeyDraft] = useState("");
  const keyEntered = keyDraft.trim() !== "";
  const keyInvalid = keyEntered && !looksLikeApiKey(keyDraft);
  const [docUrlDraft, setDocUrlDraft] = useState(docScriptUrl);
  const docUrlInvalid = docUrlDraft.trim() !== "" && !looksLikeDocScriptUrl(docUrlDraft);
  const [docTest, setDocTest] = useState<{ state: "running" | "ok" | "error"; message: string } | null>(null);
  const testDocScript = async () => {
    setDocTest({ state: "running", message: "Testing…" });
    try {
      const result = await readDoc(docUrlDraft.trim());
      setDocTest(
        result.ok
          ? { state: "ok", message: `Connected. It read ${result.items?.length ?? 0} non-empty lines.` }
          : { state: "error", message: result.error ?? "The script answered but reported an error." },
      );
    } catch (error) {
      setDocTest({ state: "error", message: error instanceof Error ? error.message : String(error) });
    }
  };
  const [copied, setCopied] = useState(false);
  const [docLink, setDocLink] = useState("");
  const linked = appsScriptForLink(docLink);
  const fileWord = linked?.kind === "sheet" ? "sheet" : "doc";
  const copyScript = async () => {
    if (!linked) return;
    await navigator.clipboard.writeText(linked.script);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  return (
    <div
      style={{
        position: "fixed",
        inset: 0,
        backgroundColor: "rgba(0,0,0,0.5)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        zIndex: 1000,
      }}
      onClick={(e) => e.target === e.currentTarget && onClose()}
    >
      <div style={{ backgroundColor: "white", borderRadius: 8, padding: 24, width: "90%", maxWidth: 600, maxHeight: "90vh", overflowY: "auto" }}>
        <h2 style={{ marginTop: 0, color: "#333" }}>Customize your homepage</h2>
        <p style={{ color: "#666" }}>Standing instructions applied to every build.</p>
        <textarea
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder="e.g. 'Focus on tech news and Rust releases', 'Always surface unread GitHub PRs first'"
          style={{
            width: "100%",
            minHeight: 200,
            padding: 12,
            fontSize: 14,
            borderRadius: 4,
            border: "1px solid #ddd",
            fontFamily: "inherit",
          }}
        />
        <label style={{ display: "block", marginTop: 16, color: "#333", fontSize: 14 }}>
          Sites the agent never reads
          <textarea
            value={blockedDraft}
            onChange={(e) => setBlockedDraft(e.target.value)}
            aria-describedby="blocked-sites-help"
            style={{ width: "100%", boxSizing: "border-box", minHeight: 120, marginTop: 8, padding: 12, fontSize: 14, borderRadius: 4, border: "1px solid #ddd", fontFamily: "inherit" }}
          />
        </label>
        <p id="blocked-sites-help" style={{ color: "#888", fontSize: 12, margin: "6px 0 0" }}>
          One per line. Subdomains are included. Use *.example.com for wildcards.
        </p>
        <label
          style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 16, color: "#333", fontSize: 14 }}
        >
          Model
          <select
            value={model}
            onChange={(e) => onChangeModel(e.target.value as HomepageModel)}
            style={{ padding: "4px 8px", fontSize: 14, borderRadius: 4, border: "1px solid #ddd" }}
          >
            {MODEL_CHOICES.map((m) => (
              <option key={m.id} value={m.id}>
                {m.label}
              </option>
            ))}
          </select>
        </label>
        <label
          style={{
            display: "flex",
            alignItems: "center",
            gap: 8,
            marginTop: 16,
            color: "#333",
            fontSize: 14,
            cursor: "pointer",
          }}
        >
          <input
            type="checkbox"
            checked={autoRebuild}
            onChange={(e) => onToggleAutoRebuild(e.target.checked)}
          />
          Rebuild automatically each morning
        </label>
        <p style={{ color: "#888", fontSize: 12, margin: "6px 0 0" }}>
          When on, the extension builds one morning edition a day in the background (first time
          Chrome is open between 5am and noon), so your next tab shows a fresh one (uses your API key).
        </p>
        <label style={{ display: "block", marginTop: 16, color: "#333", fontSize: 14 }}>
          Google Doc or Sheet script URL (watchlist and chat memory)
          <input
            type="url"
            value={docUrlDraft}
            onChange={(e) => {
              setDocUrlDraft(e.target.value);
              setDocTest(null);
            }}
            placeholder="https://script.google.com/macros/s/.../exec"
            autoComplete="off"
            aria-describedby="doc-script-help"
            style={{ width: "100%", boxSizing: "border-box", marginTop: 8, padding: 10, fontSize: 14, borderRadius: 4, border: `1px solid ${docUrlInvalid ? "#c0392b" : "#ddd"}`, fontFamily: "ui-monospace, monospace" }}
          />
        </label>
        {docUrlDraft.trim() !== "" && !docUrlInvalid && (
          <div style={{ display: "flex", alignItems: "flex-start", gap: 8, marginTop: 6, fontSize: 12 }}>
            <button
              type="button"
              onClick={testDocScript}
              disabled={docTest?.state === "running"}
              style={{ fontSize: 12, padding: "2px 8px", cursor: "pointer", flexShrink: 0 }}
            >
              Test connection
            </button>
            <a
              href={docUrlDraft.trim()}
              target="_blank"
              rel="noreferrer"
              style={{ flexShrink: 0, lineHeight: "22px" }}
              title="Opens the saved URL. It should show {&quot;ok&quot;:true,...}"
            >
              Open URL
            </a>
            {docTest && (
              <span role="status" style={{ color: docTest.state === "error" ? "#c0392b" : docTest.state === "ok" ? "#1e7e34" : "#555", lineHeight: 1.5 }}>
                {docTest.message}
              </span>
            )}
          </div>
        )}
        <div id="doc-script-help" style={{ color: docUrlInvalid ? "#c0392b" : "#888", fontSize: 12, margin: "6px 0 0", lineHeight: 1.5 }}>
          {docUrlInvalid ? (
            "That isn't an Apps Script web app URL. It looks like https://script.google.com/macros/s/…/exec"
          ) : (
            <>
              Lets &quot;Add to watchlist&quot; and the chat&apos;s memory write straight into your Google Doc or Sheet. In a Doc they go under
              &quot;Watchlist&quot; and &quot;Memory&quot; headings; in a Sheet, into &quot;Watchlist&quot; and &quot;Memory&quot; tabs (created for you).
              Google doesn&apos;t allow writing without signing in, even to a public file, so a tiny script in the file does it for you.
            </>
          )}
          <details style={{ marginTop: 6, color: "#555" }}>
            <summary style={{ cursor: "pointer" }}>One-time setup (2 minutes)</summary>
            <ol style={{ margin: "6px 0 0", paddingLeft: 18 }}>
              <li>
                Paste your Google Doc or Sheet link here:
                <input
                  type="url"
                  value={docLink}
                  onChange={(e) => setDocLink(e.target.value)}
                  placeholder="https://docs.google.com/spreadsheets/d/.../edit"
                  style={{ width: "100%", boxSizing: "border-box", margin: "4px 0", padding: 6, fontSize: 12, borderRadius: 4, border: "1px solid #ddd" }}
                />
              </li>
              <li>
                Copy the script, made for that {fileWord}:{" "}
                <button
                  type="button"
                  onClick={copyScript}
                  disabled={!linked}
                  style={{ fontSize: 12, padding: "2px 8px", cursor: linked ? "pointer" : "not-allowed" }}
                >
                  {copied ? "Copied ✓" : "Copy script"}
                </button>
              </li>
              {docLink.trim() !== "" && !linked && (
                <li style={{ color: "#c0392b", listStyle: "none" }}>
                  That isn&apos;t a Google Doc or Sheet link. It looks like https://docs.google.com/spreadsheets/d/…/edit
                </li>
              )}
              <li>In the {fileWord}, open Extensions → Apps Script and replace the code there with it.</li>
              <li>
                Save, pick <b>doGet</b> in the function menu and press Run once. Allow access when Google asks (if it
                says the app isn&apos;t verified: Advanced → Go to the project). Skipping this leaves the web app answering
                &quot;You need access&quot;.
              </li>
              <li>Deploy → New deployment → type Web app.</li>
              <li>Set Execute as: Me, and Who has access: Anyone, then Deploy.</li>
              <li>Copy the Web app URL (ends in /exec) and paste it above.</li>
            </ol>
          </details>
        </div>
        <label style={{ display: "block", marginTop: 16, color: "#333", fontSize: 14 }}>
          Anthropic API key{" "}
          <span style={{ color: "#888", fontFamily: "ui-monospace, monospace" }}>({maskApiKey(apiKey)})</span>
          <input
            type="password"
            value={keyDraft}
            onChange={(e) => setKeyDraft(e.target.value)}
            placeholder="Paste a new key to replace it (sk-ant-...)"
            autoComplete="off"
            aria-describedby="api-key-help"
            style={{ width: "100%", boxSizing: "border-box", marginTop: 8, padding: 10, fontSize: 14, borderRadius: 4, border: `1px solid ${keyInvalid ? "#c0392b" : "#ddd"}`, fontFamily: "ui-monospace, monospace" }}
          />
        </label>
        <p id="api-key-help" style={{ color: keyInvalid ? "#c0392b" : "#888", fontSize: 12, margin: "6px 0 0" }}>
          {keyInvalid
            ? "That doesn't look like an Anthropic key. Keys start with sk-ant-."
            : "Leave blank to keep the current key. Stored only in this browser."}
        </p>
        <div style={{ display: "flex", gap: 12, marginTop: 20, justifyContent: "flex-end" }}>
          <button
            onClick={onClose}
            style={{ ...btn, backgroundColor: "white", color: "#333", border: "1px solid #ddd" }}
          >
            Cancel
          </button>
          <button
            onClick={() =>
              onSave(
                draft,
                normalizeBlockList(blockedDraft.split("\n")),
                docUrlDraft.trim(),
                keyEntered ? keyDraft.trim() : undefined,
              )
            }
            disabled={keyInvalid || docUrlInvalid}
            style={{ ...btn, opacity: keyInvalid || docUrlInvalid ? 0.5 : 1 }}
          >
            Save &amp; rebuild
          </button>
        </div>
      </div>
    </div>
  );
}
