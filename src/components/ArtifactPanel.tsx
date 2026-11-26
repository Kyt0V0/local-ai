import { X } from "lucide-react";
import { useMemo, useState } from "react";
import { useStore } from "../lib/store";
import { CopyButton } from "./Markdown";
import { IconButton, Segmented } from "./ui";

const OFFLINE = `<meta http-equiv="Content-Security-Policy" content="default-src 'unsafe-inline' data: blob:; form-action 'none'">`;

function offline(html: string): string {
  const anchor = /<head[^>]*>/i.exec(html) ?? /<html[^>]*>/i.exec(html) ?? /<!doctype[^>]*>/i.exec(html);
  if (!anchor) return OFFLINE + html;
  const at = anchor.index + anchor[0].length;
  return html.slice(0, at) + OFFLINE + html.slice(at);
}

export function ArtifactPanel() {
  const artifact = useStore((s) => s.artifact);
  const setArtifact = useStore((s) => s.setArtifact);
  const previewNetwork = useStore((s) => s.settings.previewNetwork);
  const [tab, setTab] = useState<"preview" | "code">("preview");

  const srcDoc = useMemo(() => {
    if (!artifact) return "";
    const page =
      artifact.lang === "svg"
        ? `<!doctype html><html><head></head><body style="margin:0;display:grid;place-items:center;min-height:100vh;background:#fff">${artifact.code}</body></html>`
        : artifact.code;
    return previewNetwork ? page : offline(page);
  }, [artifact, previewNetwork]);

  if (!artifact) return null;
  return (
    <aside className="artifact">
      <header className="artifact-head">
        <strong>{artifact.title}</strong>
        <Segmented
          value={tab}
          onChange={setTab}
          options={[
            { value: "preview", label: "Preview" },
            { value: "code", label: "Code" },
          ]}
        />
        <span className="spacer" />
        <CopyButton text={artifact.code} />
        <IconButton label="Close preview" onClick={() => setArtifact(null)}>
          <X size={16} />
        </IconButton>
      </header>
      {tab === "preview" ? (
        <iframe className="artifact-frame" title={artifact.title} sandbox="allow-scripts allow-forms allow-modals" srcDoc={srcDoc} />
      ) : (
        <pre className="artifact-code">{artifact.code}</pre>
      )}
    </aside>
  );
}
