import { useEffect, useRef } from "react";
import { SandpackLayout, SandpackPreview, SandpackProvider } from "@codesandbox/sandpack-react";

/** Message the preview posts to ask this page to open a link. */
export const OPEN_LINK_MESSAGE = "ai-homepage:open-link";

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

      const frames = container.current?.querySelectorAll("iframe") ?? [];
      const fromPreview = Array.from(frames).some((f) => f.contentWindow === event.source);
      if (!fromPreview) return;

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

/**
 * Renders the agent's component in a Sandpack iframe. The code is
 * model-generated, so it runs sandboxed rather than in the extension's own page.
 */
export function HomepagePreview({ code }: { code: string }) {
  const container = useRef<HTMLDivElement>(null);
  useLinkHandoff(container);

  const files = {
    "/App.js": { code },
    "/link-handoff.js": { code: LINK_HANDOFF_JS, hidden: true },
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
