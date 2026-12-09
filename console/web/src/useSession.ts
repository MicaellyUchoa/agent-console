import { useCallback, useEffect, useRef, useState } from "react";
import type {
  ImageMediaType,
  EffortLevel,
  PermissionMode,
  PermissionRequest,
  RespondToPermission,
  SdkMessage,
  ServerEvent,
  SessionSummary,
  TextFile,
} from "./types";

export type OutgoingImage = { mediaType: ImageMediaType; data: string };

/** Same as the server: the close that means "stop trying". */
const SESSION_GONE = 4404;

/**
 * What the agent is doing right now, read off the stream. Without this every
 * busy state looks identical — and "montando um Write de 65 KB" is
 * indistinguishable from "travou", which is exactly how good work gets killed.
 */
export type Activity =
  | { kind: "idle" }
  | { kind: "thinking" }
  | { kind: "writing" }
  /** Composing the tool call's arguments — no text comes out while this runs. */
  | { kind: "building"; name?: string }
  | { kind: "running"; name?: string };

export type SessionConnection = {
  connected: boolean;
  session?: SessionSummary;
  messages: SdkMessage[];
  /**
   * Where `messages` starts in the stored transcript. The socket replays only
   * the last few turns, so position 0 here is rarely line 0 on disk — and every
   * index handed back for deletion has to cross that gap.
   */
  offset: number;
  permissions: PermissionRequest[];
  /** Text streaming in from the model before the complete message lands. */
  streamingText: string;
  /** Who that text belongs to, in a conversation with more than one agent. */
  streamingAgent?: string;
  activity: Activity;
  errors: string[];
  /**
   * Bumped whenever the board changed anywhere — a counter rather than the
   * board itself, because the event carries no payload and the console keeps
   * one way of learning what the board is: asking for it.
   */
  boardNonce: number;
  send: (text: string, images?: OutgoingImage[], files?: TextFile[]) => void;
  /** Drop messages locally after the server removed them. */
  forget: (indices: number[]) => void;
  interrupt: () => void;
  respondToPermission: RespondToPermission;
  setPermissionMode: (mode: PermissionMode) => void;
  setEffort: (effort: EffortLevel) => void;
};

function textDelta(event: Record<string, unknown>): string | undefined {
  if (event.type !== "content_block_delta") return undefined;
  const delta = event.delta as { type?: string; text?: string } | undefined;
  return delta?.type === "text_delta" ? delta.text : undefined;
}

/**
 * The next activity this stream event implies, or `undefined` to keep the
 * current one. Returning the previous object unchanged lets React skip the
 * render — deltas arrive by the hundred.
 */
export function nextActivity(event: Record<string, unknown>, current: Activity): Activity {
  if (event.type === "content_block_start") {
    const block = event.content_block as { type?: string; name?: string } | undefined;
    if (block?.type === "tool_use") return { kind: "building", name: block.name };
    if (block?.type === "thinking") return { kind: "thinking" };
    if (block?.type === "text") return { kind: "writing" };
    return current;
  }

  if (event.type === "content_block_delta") {
    const delta = event.delta as { type?: string } | undefined;
    if (delta?.type === "text_delta") return current.kind === "writing" ? current : { kind: "writing" };
    if (delta?.type === "thinking_delta")
      return current.kind === "thinking" ? current : { kind: "thinking" };
    // input_json_delta: still composing the same tool call.
    return current;
  }

  // The arguments are complete; from here the tool itself is what takes time.
  if (event.type === "content_block_stop" && current.kind === "building") {
    return { kind: "running", name: current.name };
  }

  return current;
}

export function useSession(sessionId: string | undefined, connect = true): SessionConnection {
  const socketRef = useRef<WebSocket | null>(null);
  /** Prompts typed before the socket was ready — waking a sleeping
   * conversation means the first message is written before there is anything
   * to write it to. Tied to one conversation: switching drops it. */
  const outbox = useRef<Record<string, unknown>[]>([]);
  const [connected, setConnected] = useState(false);
  const [session, setSession] = useState<SessionSummary>();
  const [messages, setMessages] = useState<SdkMessage[]>([]);
  const [offset, setOffset] = useState(0);
  const [permissions, setPermissions] = useState<PermissionRequest[]>([]);
  const [streamingText, setStreamingText] = useState("");
  const [streamingAgent, setStreamingAgent] = useState<string>();
  const [activity, setActivity] = useState<Activity>({ kind: "idle" });
  const [errors, setErrors] = useState<string[]>([]);
  // Survives a conversation switch: the board is global, so what it knows does
  // not belong to whichever chat happened to be open when it changed.
  const [boardNonce, setBoardNonce] = useState(0);

  useEffect(() => {
    outbox.current = [];
  }, [sessionId]);

  useEffect(() => {
    setMessages([]);
    setOffset(0);
    setPermissions([]);
    setStreamingText("");
    setStreamingAgent(undefined);
    setActivity({ kind: "idle" });
    setErrors([]);

    // Nothing to connect to: a conversation whose agent is gone. Drop the live
    // state so nothing from the last session bleeds into it.
    if (!sessionId || !connect) {
      setConnected(false);
      setSession(undefined);
      return;
    }

    // A socket that closed on its own is not the end of the conversation: the
    // server already answers a late joiner, so reconnecting is just joining again.
    let done = false;
    let attempt = 0;
    let retry: ReturnType<typeof setTimeout> | undefined;

    const open = () => {
      const protocol = location.protocol === "https:" ? "wss:" : "ws:";
      const socket = new WebSocket(`${protocol}//${location.host}/ws?session=${sessionId}`);
      socketRef.current = socket;

      socket.onopen = () => {
        attempt = 0;
        setConnected(true);
        const queued = outbox.current;
        outbox.current = [];
        for (const payload of queued) socket.send(JSON.stringify(payload));
      };

      socket.onclose = (event) => {
        setConnected(false);
        if (done || event.code === SESSION_GONE) return;
        retry = setTimeout(open, Math.min(300 * 2 ** attempt, 5000));
        attempt += 1;
      };

      socket.onmessage = (raw) => {
        const event = JSON.parse(raw.data as string) as ServerEvent;
        switch (event.type) {
          case "session":
            setSession(event.session);
            break;
          // Arrives before the replay, so the messages that follow land on top of
          // a known origin. On a reconnect the replay repeats what is already on
          // screen, so it clears first or the conversation comes back doubled.
          case "history":
            setMessages([]);
            setPermissions([]);
            setStreamingText("");
            setOffset(event.offset);
            break;
          case "state":
            setSession((prev) => (prev ? { ...prev, state: event.state } : prev));
            if (event.state === "idle") {
              setStreamingText("");
              setActivity({ kind: "idle" });
            }
            break;
          case "message":
            if (event.message.type === "stream_event") {
              const partial = event.message.event;
              const who = event.message.agent;
              if (typeof who === "string") setStreamingAgent(who);
              setActivity((prev) => nextActivity(partial, prev));
              const delta = textDelta(partial);
              if (delta) setStreamingText((prev) => prev + delta);
              return; // partials are live-only; they never enter the transcript
            }
            // The complete message supersedes whatever was streaming.
            if (event.message.type === "assistant") setStreamingText("");
            // A tool result means the tool is done and the model picks up again.
            if (event.message.type === "user") setActivity({ kind: "thinking" });
            setMessages((prev) => [...prev, event.message]);
            break;
          case "permission_request":
            setPermissions((prev) => [
              ...prev,
              { id: event.id, toolName: event.toolName, input: event.input, agent: event.agent },
            ]);
            break;
          case "permission_resolved":
            setPermissions((prev) => prev.filter((p) => p.id !== event.id));
            break;
          case "board":
            setBoardNonce((n) => n + 1);
            break;
          case "error":
            setErrors((prev) => [...prev, event.error]);
            break;
          case "closed":
            setSession((prev) => (prev ? { ...prev, state: "idle" } : prev));
            break;
          case "stderr":
            break; // surfaced in the server log only
        }
      };
    };

    open();

    // A tab frozen in the background wakes with a dead socket and a throttled
    // timer; coming back into view or online is the cue to retry now.
    const now = () => {
      if (done) return;
      const socket = socketRef.current;
      // CONNECTING/CLOSING still owe a close event, whose handler retries.
      if (socket && socket.readyState !== WebSocket.CLOSED) return;
      clearTimeout(retry);
      attempt = 0;
      open();
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") now();
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("online", now);

    return () => {
      done = true;
      clearTimeout(retry);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("online", now);
      socketRef.current?.close();
      socketRef.current = null;
    };
  }, [sessionId, connect]);

  const post = useCallback((payload: Record<string, unknown>) => {
    const socket = socketRef.current;
    if (socket?.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify(payload));
      return;
    }
    // Only prompts are worth holding: a stale interrupt or permission answer
    // would land in the wrong turn.
    if (payload.type === "prompt") outbox.current.push(payload);
  }, []);

  // The server broadcasts the prompt back as a `user` message, so there is
  // nothing to append locally.
  const send = useCallback(
    (text: string, images: OutgoingImage[] = [], files: TextFile[] = []) =>
      post({ type: "prompt", text, images, files }),
    [post],
  );

  // Indices line up with the stored transcript because both sides keep exactly
  // the same messages — everything except the live-only stream fragments.
  const forget = useCallback((indices: number[]) => {
    const doomed = new Set(indices);
    setMessages((prev) => prev.filter((_, index) => !doomed.has(index)));
  }, []);

  return {
    connected,
    session,
    messages,
    offset,
    permissions,
    streamingText,
    streamingAgent,
    activity,
    errors,
    boardNonce,
    send,
    forget,
    interrupt: useCallback(() => post({ type: "interrupt" }), [post]),
    // `updatedInput` is how an answered question travels: allow the tool call,
    // but with the user's answers written into its input.
    respondToPermission: useCallback<RespondToPermission>(
      (id, behavior, detail) =>
        post({
          type: "permission_response",
          id,
          behavior,
          updatedInput: detail?.updatedInput,
          message: detail?.message,
        }),
      [post],
    ),
    setPermissionMode: useCallback(
      (mode: PermissionMode) => post({ type: "set_permission_mode", mode }),
      [post],
    ),
    setEffort: useCallback(
      (effort: EffortLevel) => post({ type: "set_effort", effort }),
      [post],
    ),
  };
}
