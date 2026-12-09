import { useEffect, useRef } from "react";
import { SandpackLayout, SandpackPreview, SandpackProvider } from "@codesandbox/sandpack-react";
import { loadSettings } from "@/lib/storage";
import { addToWatchlist, readDoc, sanitizeItem, type DocScriptResult } from "@/lib/watchlist";

/** Message the preview posts to ask this page to open a link. */
export const OPEN_LINK_MESSAGE = "ai-homepage:open-link";
/** Preview → page: a watchlist request ({ id, action: "add" | "list", item? }). */
export const WATCHLIST_MESSAGE = "ai-homepage:watchlist";
/** Page → preview: the answer to a watchlist request, matched by id. */
export const WATCHLIST_RESULT_MESSAGE = "ai-homepage:watchlist-result";

/**
 * Runs inside the preview, before the homepage mounts, and gives the
 * model-written component \`window.homepage\`: a promise API whose calls the
 * extension page carries out (the sandboxed iframe can't reach the network
 * with the extension's permissions itself).
 */
const HOMEPAGE_API_JS = `const REQ = ${JSON.stringify(WATCHLIST_MESSAGE)};
const RES = ${JSON.stringify(WATCHLIST_RESULT_MESSAGE)};
const pending = new Map();
let nextId = 1;

window.addEventListener("message", (event) => {
  const data = event.data;
  if (event.source !== window.parent || !data || data.type !== RES) return;
  const done = pending.get(data.id);
  if (!done) return;
  pending.delete(data.id);
  done(data.result);
});

function request(action, item) {
  return new Promise((resolve) => {
    const id = nextId++;
    pending.set(id, resolve);
    window.parent.postMessage({ type: REQ, id, action, item }, "*");
    setTimeout(() => {
      if (pending.delete(id)) resolve({ ok: false, error: "timeout" });
    }, 20000);
  });
}

window.homepage = Object.freeze({
  addToWatchlist: (item) => request("add", item),
  getWatchlist: () => request("list"),
});`;

/**
 * Runs inside the preview, before the homepage mounts. Sandpack's iframe is
 * sandboxed without `allow-popups-to-escape-sandbox`, so a link opened from it
 * either loads inside the iframe or in a popup that inherits the sandbox.
 * Sites that send X-Frame-Options or Cross-Origin-Opener-Policy (Google News,
 * for one) refuse both with ERR_BLOCKED_BY_RESPONSE. So every link click and
 * window.open is handed to the extension page, which opens a normal tab.
 */
const LINK_HANDOFF_JS = `const OPEN = ${JSON.stringify(OPEN_LINK_MESSAGE)};

function handOff(url, background) {
  let href;
  try {
    href = new URL(url, document.baseURI).href;
  } catch {
    return false;
  }
  if (!/^https?:/i.test(href)) return false;
  window.parent.postMessage({ type: OPEN, url: href, background: !!background }, "*");
  return true;
}

function onLinkClick(event) {
  if (event.defaultPrevented) return;
  if (event.type === "click" && event.button !== 0) return;
  if (event.type === "auxclick" && event.button !== 1) return;
  const target = event.target;
  const anchor = target && target.closest ? target.closest("a[href]") : null;
  if (!anchor) return;
  const raw = anchor.getAttribute("href");
  if (!raw || raw.startsWith("#")) return;
  const background = event.type === "auxclick" || event.metaKey || event.ctrlKey;
  if (handOff(anchor.href, background)) event.preventDefault();
}

document.addEventListener("click", onLinkClick, true);
document.addEventListener("auxclick", onLinkClick, true);

window.open = function (url) {
  if (url != null) handOff(String(url), false);
  return null;
};`;

const INDEX_JS = `import "./link-handoff";
import "./homepage-api";
import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";

const root = ReactDOM.createRoot(document.getElementById("root"));
root.render(<App />);`;

const INDEX_HTML = `<!DOCTYPE html>
<html><head><title>My Personalized Homepage</title></head>
<body><div id="root"></div></body></html>`;

/** Opens links the preview hands off, but only from the preview's own frame. */
function useLinkHandoff(container: React.RefObject<HTMLDivElement | null>) {
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const data = event.data as { type?: unknown; url?: unknown; background?: unknown } | null;
      if (!data || data.type !== OPEN_LINK_MESSAGE || typeof data.url !== "string") return;

      if (!fromPreview(container, event.source)) return;

      let url: URL;
      try {
        url = new URL(data.url);
      } catch {
        return;
      }
      if (url.protocol !== "https:" && url.protocol !== "http:") return;

      void browser.tabs.create({ url: url.href, active: data.background !== true });
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [container]);
}

/** True when the message came from the preview's own iframe. */
function fromPreview(container: React.RefObject<HTMLDivElement | null>, source: MessageEventSource | null) {
  const frames = container.current?.querySelectorAll("iframe") ?? [];
  return Array.from(frames).some((f) => f.contentWindow === source);
}

/**
 * Carries out window.homepage watchlist calls for the preview: the extension
 * page has the host permissions to POST to the user's Apps Script, the
 * sandboxed preview does not.
 */
function useWatchlistBridge(
  container: React.RefObject<HTMLDivElement | null>,
  onNotice?: (message: string, kind: "ok" | "error") => void,
) {
  useEffect(() => {
    const onMessage = async (event: MessageEvent) => {
      const data = event.data as { type?: unknown; id?: unknown; action?: unknown; item?: unknown } | null;
      if (!data || data.type !== WATCHLIST_MESSAGE || typeof data.id !== "number") return;
      if (!fromPreview(container, event.source)) return;
      const source = event.source as Window;

      let result: DocScriptResult;
      try {
        const { docScriptUrl } = await loadSettings();
        if (!docScriptUrl) {
          result = { ok: false, error: "not-configured" };
          if (data.action === "add") {
            onNotice?.("Watchlist saving isn't set up yet. Open Settings → Google Doc or Sheet to connect it.", "error");
          }
        } else if (data.action === "add") {
          const item = sanitizeItem(data.item);
          if (!item) {
            result = { ok: false, error: "A title is required." };
          } else {
            result = await addToWatchlist(docScriptUrl, item);
            if (result.ok) {
              onNotice?.(
                result.duplicate ? `"${item.title}" is already in your watchlist.` : `Added "${item.title}" to your watchlist doc.`,
                "ok",
              );
            } else {
              onNotice?.(`Couldn't add "${item.title}": ${result.error ?? "unknown error"}`, "error");
            }
          }
        } else if (data.action === "list") {
          result = await readDoc(docScriptUrl);
        } else {
          result = { ok: false, error: "Unknown action." };
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        result = { ok: false, error: message };
        if (data.action === "add") onNotice?.(`Couldn't save to the watchlist: ${message}`, "error");
      }
      source.postMessage({ type: WATCHLIST_RESULT_MESSAGE, id: data.id, result }, "*");
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [container, onNotice]);
}

/**
 * Renders the agent's component in a Sandpack iframe. The code is
 * model-generated, so it runs sandboxed rather than in the extension's own page.
 */
export function HomepagePreview({
  code,
  onNotice,
}: {
  code: string;
  onNotice?: (message: string, kind: "ok" | "error") => void;
}) {
  const container = useRef<HTMLDivElement>(null);
  useLinkHandoff(container);
  useWatchlistBridge(container, onNotice);

  const files = {
    "/App.js": { code },
    "/link-handoff.js": { code: LINK_HANDOFF_JS, hidden: true },
    "/homepage-api.js": { code: HOMEPAGE_API_JS, hidden: true },
    "/index.js": { code: INDEX_JS },
    "/index.html": { code: INDEX_HTML },
  };

  return (
    <div ref={container}>
      <SandpackProvider files={files} template="react" options={{ autorun: true }}>
        <SandpackLayout style={{ height: "100vh", width: "100vw" }}>
          <SandpackPreview style={{ height: "100%" }} />
        </SandpackLayout>
      </SandpackProvider>
    </div>
  );
}
