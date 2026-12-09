import type {
  Agent,
  AutonomousEntry,
  AutonomousRun,
  TimelineItem,
  Board,
  ContextUsage,
  PastBoard,
  PermissionMode,
  SdkMessage,
  SessionHit,
  SmartHit,
  PlanLimits,
  SessionSummary,
  TaskLane,
  TopicStatus,
  Usage,
  Window,
} from "./types";

async function json<T>(response: Response): Promise<T> {
  if (!response.ok) {
    const body = await response.text();
    throw new Error(body || `${response.status} ${response.statusText}`);
  }
  return response.json() as Promise<T>;
}

export function fetchAgents(): Promise<Agent[]> {
  return fetch("/api/agents").then(json<Agent[]>);
}

export function fetchSessions(): Promise<SessionSummary[]> {
  return fetch("/api/sessions").then(json<SessionSummary[]>);
}

/** Search inside what was said, across every stored conversation. */
export function searchConversations(query: string, signal?: AbortSignal): Promise<SessionHit[]> {
  return fetch(`/api/search?q=${encodeURIComponent(query)}`, { signal }).then(json<SessionHit[]>);
}

/** Conversations that fit a description, best first. One model call per search. */
export function smartSearch(query: string, signal?: AbortSignal): Promise<SmartHit[]> {
  return fetch(`/api/smart-search?q=${encodeURIComponent(query)}`, { signal }).then(json<SmartHit[]>);
}

/** Plan quota for the account, read from whichever agent is running. */
export function fetchLimits(): Promise<PlanLimits> {
  return fetch("/api/limits").then(json<PlanLimits>);
}

/** How full the context is. Null unless an agent is alive behind it. */
export function fetchContext(id: string): Promise<ContextUsage | null> {
  return fetch(`/api/sessions/${id}/context`).then(json<ContextUsage | null>);
}

/** Cost and cache savings for one conversation, live or archived. */
export function fetchUsage(id: string): Promise<Usage> {
  return fetch(`/api/sessions/${id}/usage`).then(json<Usage>);
}

export function createSession(body: {
  agent: string;
  cwd: string;
  permissionMode: PermissionMode;
}): Promise<SessionSummary> {
  return fetch("/api/sessions", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }).then(json<SessionSummary>);
}

export async function deleteSession(id: string): Promise<void> {
  const response = await fetch(`/api/sessions/${id}`, { method: "DELETE" });
  if (!response.ok && response.status !== 404) {
    throw new Error(`failed to close session: ${response.status}`);
  }
}

/** Mark a topic active or parked. Works live or archived — see `TopicStatus`. */
export function fetchPins(): Promise<string[]> {
  return fetch("/api/pins").then(json<string[]>);
}

export function setPinned(id: string, pinned: boolean): Promise<string[]> {
  return fetch(`/api/sessions/${id}/pin`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ pinned }),
  }).then(json<string[]>);
}

export function setTopicStatus(id: string, topicStatus: TopicStatus): Promise<SessionSummary> {
  return fetch(`/api/sessions/${id}/topic-status`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ topicStatus }),
  }).then(json<SessionSummary>);
}

/**
 * Ask again for the "Projeto X" label — for a conversation from before it
 * existed, or whose first attempt never landed. Works live or archived.
 */
export function recomputeSubject(id: string): Promise<SessionSummary> {
  return fetch(`/api/sessions/${id}/subject`, { method: "POST" }).then(json<SessionSummary>);
}

/** Conversations kept on disk, with no agent behind them right now. */
export function fetchHistory(): Promise<SessionSummary[]> {
  return fetch("/api/history").then(json<SessionSummary[]>);
}

/**
 * The tail of a conversation — the last few turns, not the whole transcript.
 * `before` walks back a page at a time; the answer says where it starts, which
 * is what keeps deleting a message pointed at the right line.
 */
export function fetchStoredMessages(id: string, before?: number): Promise<Window> {
  const query = before === undefined ? "" : `?before=${before}`;
  return fetch(`/api/history/${id}/messages${query}`).then(json<Window>);
}

/**
 * Put a new agent behind an existing conversation. Same id, same transcript —
 * the agent starts blank and the transcript gets a divider saying so.
 */
export function wakeConversation(id: string): Promise<SessionSummary> {
  return fetch("/api/sessions", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ conversation: id }),
  }).then(json<SessionSummary>);
}

export async function deleteHistory(id: string): Promise<void> {
  const response = await fetch(`/api/history/${id}`, { method: "DELETE" });
  if (!response.ok && response.status !== 404) {
    throw new Error(`failed to delete history: ${response.status}`);
  }
}

export function avatarUrl(agent: string, nonce: number): string {
  return `/api/avatars/${encodeURIComponent(agent)}?v=${nonce}`;
}

export async function putAvatar(agent: string, dataUrl: string): Promise<void> {
  const response = await fetch(`/api/avatars/${encodeURIComponent(agent)}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ dataUrl }),
  });
  if (!response.ok) throw new Error(await response.text());
}

export async function deleteAvatar(agent: string): Promise<void> {
  const response = await fetch(`/api/avatars/${encodeURIComponent(agent)}`, { method: "DELETE" });
  if (!response.ok) throw new Error(`failed to remove the picture: ${response.status}`);
}

/** The task list, or null when there is no board open. */
export function fetchBoard(): Promise<Board | null> {
  return fetch("/api/board").then(json<Board | null>);
}

/** Lists already closed, newest first — what past days actually cost. */
export function fetchBoardHistory(): Promise<PastBoard[]> {
  return fetch("/api/board/history").then(json<PastBoard[]>);
}

/**
 * The bar's buttons. `confirm` is the one that matters: closing a task is the
 * act the board reserves for a person, and this is that act with no agent
 * between the click and the database.
 */
export function actOnTask(
  id: number,
  action: "confirm" | "start" | "reopen" | "drop" | "pause" | "report",
): Promise<Board> {
  return fetch(`/api/board/tasks/${id}/${action}`, { method: "POST" }).then(json<Board>);
}

const jsonBody = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

/** A card added from the kanban. Opens this week's list if there is none. */
export function addTask(title: string, note?: string): Promise<Board> {
  return fetch("/api/board/tasks", jsonBody("POST", { title, note })).then(json<Board>);
}

export function updateTask(id: number, patch: { title?: string; note?: string }): Promise<Board> {
  return fetch(`/api/board/tasks/${id}`, jsonBody("PATCH", patch)).then(json<Board>);
}

/** Detailed kanban: Spike, Blocked, or `null` for plain "A fazer". */
export function setTaskLane(id: number, lane: TaskLane | null): Promise<Board> {
  return fetch(`/api/board/tasks/${id}/lane`, jsonBody("POST", { lane })).then(json<Board>);
}

export function setTaskRefs(id: number, refs: { branches?: string[]; links?: string[] }): Promise<Board> {
  return fetch(`/api/board/tasks/${id}/refs`, jsonBody("PUT", refs)).then(json<Board>);
}

/** "Pedir ajuda": a group conversation about the task, with these agents already asked in. */
export function kickoffTask(
  id: number,
  body: { agents: string[]; cwd?: string; message?: string },
): Promise<SessionSummary> {
  return fetch(`/api/board/tasks/${id}/kickoff`, jsonBody("POST", body)).then(json<SessionSummary>);
}

/** Name a conversation's subject yourself. */
export function renameSession(id: string, subject: string): Promise<SessionSummary> {
  return fetch(`/api/sessions/${id}/rename`, jsonBody("POST", { subject })).then(json<SessionSummary>);
}

/** Remove messages from the console's copy of a conversation. */
export function deleteMessages(
  id: string,
  indices: number[],
): Promise<{ removed: number; freed: number }> {
  return fetch(`/api/history/${id}/messages`, {
    method: "DELETE",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ indices }),
  }).then(json<{ removed: number; freed: number }>);
}

/** Side question about a passage: the answer streams through `onChunk` and never enters the conversation. */
export async function askAside(
  id: string,
  body: { quote: string; question: string; thread: { question: string; answer: string }[] },
  onChunk: (text: string) => void,
  signal: AbortSignal,
): Promise<void> {
  const response = await fetch(`/api/sessions/${id}/aside`, { ...jsonBody("POST", body), signal });
  if (!response.ok || !response.body) {
    const text = await response.text();
    let message = text;
    try {
      message = (JSON.parse(text) as { error?: string }).error ?? text;
    } catch {
      /* plain text */
    }
    throw new Error(message || `${response.status} ${response.statusText}`);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    onChunk(decoder.decode(value, { stream: true }));
  }
}

export function fetchAutonomous(): Promise<AutonomousEntry[]> {
  return fetch("/api/autonomos").then(json<AutonomousEntry[]>);
}

export function runAutonomousNow(agent: string): Promise<AutonomousRun> {
  return fetch(`/api/autonomos/${encodeURIComponent(agent)}/run`, { method: "POST" }).then(json<AutonomousRun>);
}

export function setAutonomousEnabled(agent: string, on: boolean): Promise<{ ok: true }> {
  return fetch(`/api/autonomos/${encodeURIComponent(agent)}/enabled`, jsonBody("PUT", { on })).then(
    json<{ ok: true }>,
  );
}

export function fetchRunTimeline(runId: number): Promise<TimelineItem[]> {
  return fetch(`/api/autonomos/runs/${runId}/timeline`).then(json<TimelineItem[]>);
}

export function fetchPendingReviews(): Promise<AutonomousRun[]> {
  return fetch("/api/autonomos/pending").then(json<AutonomousRun[]>);
}

export function markReviewsSeen(): Promise<{ ok: true }> {
  return fetch("/api/autonomos/seen", { method: "POST" }).then(json<{ ok: true }>);
}
