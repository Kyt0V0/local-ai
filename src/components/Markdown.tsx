import { Check, Copy, Play } from "lucide-react";
import { isValidElement, memo, useState, type ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import rehypeHighlight from "rehype-highlight";
import remarkGfm from "remark-gfm";
import { native } from "../lib/bridge";
import { useStore } from "../lib/store";

function nodeText(node: ReactNode): string {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(nodeText).join("");
  if (isValidElement(node)) return nodeText((node.props as { children?: ReactNode }).children);
  return "";
}

export function CopyButton({ text, label = "Copy" }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className="mini-btn"
      onClick={() => {
        void navigator.clipboard.writeText(text).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        });
      }}
    >
      {copied ? <Check size={13} /> : <Copy size={13} />}
      {copied ? "Copied" : label}
    </button>
  );
}

const PREVIEWABLE = new Set(["html", "svg", "xml"]);

function CodeBlock({ children }: { children?: ReactNode }) {
  const setArtifact = useStore((s) => s.setArtifact);
  const child = Array.isArray(children) ? children[0] : children;
  const className = isValidElement(child) ? String((child.props as { className?: string }).className ?? "") : "";
  const lang = /language-([\w+#-]+)/.exec(className)?.[1] ?? "";
  const code = nodeText(children).replace(/\n$/, "");
  const canPreview = PREVIEWABLE.has(lang) && (lang !== "xml" || /<svg[\s>]/.test(code));
  return (
    <div className="code-block">
      <div className="code-head">
        <span className="code-lang">{lang || "text"}</span>
        <span className="code-actions">
          {canPreview && (
            <button
              type="button"
              className="mini-btn"
              onClick={() => setArtifact({ title: lang === "html" ? "HTML preview" : "SVG preview", lang: lang === "xml" ? "svg" : lang, code })}
            >
              <Play size={13} />
              Preview
            </button>
          )}
          <CopyButton text={code} />
        </span>
      </div>
      <pre>{children}</pre>
    </div>
  );
}

export const Markdown = memo(function Markdown({ text }: { text: string }) {
  return (
    <div className="markdown">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        rehypePlugins={[rehypeHighlight]}
        components={{
          pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
          a: ({ href, children }) => (
            <a
              href={href}
              onClick={(e) => {
                e.preventDefault();
                if (href) void native.openExternal(href);
              }}
            >
              {children}
            </a>
          ),
          table: ({ children }) => (
            <div className="table-wrap">
              <table>{children}</table>
            </div>
          ),
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
});
