import {
  AlertTriangle,
  Ban,
  Brain,
  Check,
  ChevronRight,
  FilePen,
  FileText,
  FolderOpen,
  Globe,
  Search,
  Terminal,
  Wrench,
} from "lucide-react";
import { useState } from "react";
import { resolveApproval } from "../lib/agent";
import { describeCall } from "../lib/tools";
import type { Message, ToolCall } from "../lib/types";
import { cx } from "../lib/util";
import { Spinner } from "./ui";

function ToolIcon({ name }: { name: string }) {
  const size = 14;
  switch (name) {
    case "list_directory":
      return <FolderOpen size={size} />;
    case "read_file":
      return <FileText size={size} />;
    case "search_files":
      return <Search size={size} />;
    case "write_file":
    case "edit_file":
      return <FilePen size={size} />;
    case "run_command":
      return <Terminal size={size} />;
    case "web_search":
    case "web_fetch":
      return <Globe size={size} />;
    case "remember":
      return <Brain size={size} />;
    default:
      return <Wrench size={size} />;
  }
}

const str = (v: unknown) => (typeof v === "string" ? v : v == null ? "" : JSON.stringify(v, null, 2));

function CallDetails({ call }: { call: ToolCall }) {
  const a = call.args ?? {};
  if (call.parseError !== undefined) return <pre className="tool-pre error">{call.parseError}</pre>;
  if (call.name === "edit_file") {
    return (
      <div className="diff">
        <pre className="diff-old">{str(a.old_string)}</pre>
        <pre className="diff-new">{str(a.new_string)}</pre>
      </div>
    );
  }
  if (call.name === "write_file") return <pre className="tool-pre diff-new">{str(a.content)}</pre>;
  if (call.name === "run_command") return <pre className="tool-pre">$ {str(a.command)}</pre>;
  const entries = Object.entries(a);
  if (!entries.length) return null;
  return <pre className="tool-pre">{entries.map(([k, v]) => `${k}: ${str(v)}`).join("\n")}</pre>;
}

export function ToolCard({
  call,
  result,
  running,
  awaitingApproval,
  convRunning,
}: {
  call: ToolCall;
  result?: Message;
  running: boolean;
  awaitingApproval: boolean;
  convRunning: boolean;
}) {
  const [open, setOpen] = useState(false);
  const { verb, target } = describeCall(call);
  const cancelled = !result && !running && !awaitingApproval && !convRunning;
  const status = awaitingApproval ? "approval" : running || (!result && convRunning) ? "running" : result?.denied ? "denied" : result?.isError || cancelled ? "error" : "done";
  const expanded = open || awaitingApproval;

  return (
    <div className={cx("tool-card", `is-${status}`)}>
      <button type="button" className="tool-head" onClick={() => setOpen((o) => !o)} aria-expanded={expanded}>
        <span className="tool-icon">
          <ToolIcon name={call.name} />
        </span>
        <span className="tool-title">
          <span className="tool-verb">{verb}</span>
          {target && <span className="tool-target">{target}</span>}
        </span>
        <span className="tool-status">
          {status === "running" && <Spinner />}
          {status === "done" && <Check size={14} />}
          {status === "denied" && <Ban size={14} />}
          {status === "error" && <AlertTriangle size={14} />}
          {status === "approval" && <span className="tool-wait">Needs your OK</span>}
        </span>
        <ChevronRight size={14} className={cx("chev", expanded && "open")} />
      </button>
      {expanded && (
        <div className="tool-body">
          <CallDetails call={call} />
          {result && (
            <>
              <div className="tool-label">{result.denied ? "Declined" : result.isError ? "Error" : "Result"}</div>
              <pre className={cx("tool-pre", result.isError && "error")}>{result.content}</pre>
            </>
          )}
          {cancelled && <div className="tool-label">Stopped before it finished</div>}
        </div>
      )}
      {awaitingApproval && (
        <div className="tool-approval">
          <span className="approval-text">
            {call.name === "run_command" ? "Allow this command to run on your computer?" : "Allow this change to your files?"}
          </span>
          <span className="approval-actions">
            <button type="button" className="btn ghost" onClick={() => resolveApproval(call.id, "deny")}>
              Deny
            </button>
            <button type="button" className="btn ghost" onClick={() => resolveApproval(call.id, "always")} title="Don't ask again for this tool in this chat">
              Always allow
            </button>
            <button type="button" className="btn primary" onClick={() => resolveApproval(call.id, "allow")}>
              Allow
            </button>
          </span>
        </div>
      )}
    </div>
  );
}
