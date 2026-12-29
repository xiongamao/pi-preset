/**
 * Pi extension: auto-name unnamed Orca-dispatched worker sessions.
 *
 * Orca dispatches Pi workers over RPC (`pi --mode rpc`) and reuses Pi's
 * session store, but does not call `set_session_name`. Pi then falls back to
 * showing the first user message (the Orca dispatch preamble) in `/resume`.
 *
 * Safety rules:
 * - Only runs when the current session has no name (`!pi.getSessionName()`).
 * - Only runs when the first matching user prompt is an Orca dispatch preamble:
 *   it must start with the Orca opening line and contain `Your task ID is: task_...`
 *   in its header.
 * - Names at most once per extension instance; later turns never overwrite.
 */

const ORCA_OPENING = "You are working inside Orca, a multi-agent IDE.";
const TASK_ID_RE = /\bYour task ID is:\s*(task_[A-Za-z0-9_-]+)/;
const TASK_SECTION_RE = /^\s*===\s*TASK\s*===\s*$/i;
const TASK_LABEL_RE = /^(?:#{1,6}\s*)?(?:任务|task|title)\s*[:：]\s*/i;
const TITLE_LABEL_FALLBACK_RE = /^(?:#{1,6}\s*)?(?:任务|task|title)\s*[:：]\s*(.+)$/i;
const NAME_PREFIX = "[orca] ";
const MAX_TITLE_CHARS = 64;

export interface BeforeAgentStartEventLike {
  type: string;
  messageType?: "user" | "custom";
  prompt?: string;
}

export interface SessionNamerApi {
  on(
    event: "before_agent_start",
    handler: (event: BeforeAgentStartEventLike) => void | Promise<void>,
  ): void;
  getSessionName(): string | undefined;
  setSessionName(name: string): void;
}

/** Return true when the text is an Orca worker dispatch preamble. */
export function isOrcaDispatchPreamble(text: unknown): boolean {
  if (typeof text !== "string") return false;
  const trimmed = text.replace(/^\uFEFF/, "").trimStart();
  if (!trimmed.startsWith(ORCA_OPENING)) return false;
  // The task ID lives in the preamble header near the top. Limiting the scan
  // keeps an ordinary user message that merely quotes the opening line later on
  // from matching.
  return TASK_ID_RE.test(trimmed.slice(0, 1200));
}

/** Extract the `task_...` ID from an Orca dispatch preamble header. */
export function extractTaskId(text: string): string | undefined {
  if (typeof text !== "string") return undefined;
  const trimmed = text.replace(/^\uFEFF/, "").trimStart();
  if (!trimmed.startsWith(ORCA_OPENING)) return undefined;
  return TASK_ID_RE.exec(trimmed.slice(0, 1200))?.[1];
}

function cleanTitleLine(rawLine: string): string | undefined {
  let line = rawLine.trim();
  if (!line) return undefined;
  if (TASK_SECTION_RE.test(line)) return undefined;
  if (/^(?:-{3,}|\*{3,}|={3,})$/.test(line)) return undefined;

  // Strip blockquote / list markers before heading and label cleanup.
  line = line.replace(/^(?:>\s*)+/, "");
  line = line.replace(/^[-*+]\s+/, "");
  line = line.replace(/^#{1,6}\s+/, "");

  // Strip simple markdown emphasis wrappers / inline code fences.
  line = line.replace(/\*\*|__/g, "");
  line = line.replace(/`([^`]*)`/g, "$1");
  line = line.replace(/`/g, "");

  // Strip a leading "任务：" / "Task:" / "Title:" label (possibly repeated).
  for (let i = 0; i < 2; i++) {
    const next = line.replace(TASK_LABEL_RE, "").trim();
    if (next === line) break;
    line = next;
  }

  // Strip surrounding straight quotes if the whole title is quoted.
  line = line.replace(/^["'“”‘’]+|["'“”‘’]+$/g, "").trim();

  // Collapse all whitespace into single spaces.
  line = line.replace(/\s+/g, " ").trim();
  if (!line) return undefined;
  return line;
}

function truncateTitle(title: string, maxChars = MAX_TITLE_CHARS): string {
  const chars = Array.from(title);
  if (chars.length <= maxChars) return title;
  const cut = chars.slice(0, maxChars - 1).join("").trimEnd();
  return `${cut}…`;
}

/**
 * Extract a readable title from the task body.
 * Prefers the first non-empty line after `=== TASK ===`, falling back to a
 * `任务：` / `Task:` label anywhere in the text.
 */
export function extractTaskTitle(text: string): string | undefined {
  if (typeof text !== "string") return undefined;

  const lines = text.split(/\r?\n/);
  const markerIndex = lines.findIndex((line) => TASK_SECTION_RE.test(line));
  if (markerIndex >= 0) {
    for (let i = markerIndex + 1; i < lines.length; i++) {
      const cleaned = cleanTitleLine(lines[i]);
      if (cleaned) return truncateTitle(cleaned);
    }
  }

  for (const line of lines) {
    if (!line.trim()) continue;
    if (!/^\s*(?:#{1,6}\s*)?(?:任务|task|title)\s*[:：]/i.test(line)) continue;
    const cleaned = cleanTitleLine(line);
    if (cleaned) return truncateTitle(cleaned);
  }

  return undefined;
}

/** Build the session name for an Orca dispatch prompt, or undefined if not a dispatch. */
export function buildSessionName(text: string): string | undefined {
  if (!isOrcaDispatchPreamble(text)) return undefined;
  const title = extractTaskTitle(text);
  if (title) return `${NAME_PREFIX}${title}`;
  const taskId = extractTaskId(text);
  if (taskId) return `${NAME_PREFIX}${taskId}`;
  return undefined;
}

export default function orcaWorkerNamer(pi: SessionNamerApi): void {
  let handled = false;

  pi.on("before_agent_start", (event) => {
    if (handled) return;
    if (event.messageType !== "user") return;

    const prompt = event.prompt;
    if (!isOrcaDispatchPreamble(prompt)) return;

    // Never overwrite a name set by the user, Orca, or `--name`.
    if (pi.getSessionName()?.trim()) {
      handled = true;
      return;
    }

    const name = buildSessionName(prompt as string);
    if (!name) return;

    pi.setSessionName(name);
    handled = true;
  });
}
