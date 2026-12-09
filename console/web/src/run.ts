import type { ContentBlock } from "./types";

/**
 * Where a long procedure got to, read back out of the transcript.
 *
 * The agent reports each step with `mcp__run__step`, and the tool call is part
 * of the conversation like any other — so this needs no socket, no server state
 * and no new event: a reply reopened tomorrow still knows it was step 4 of 10,
 * and which warnings came out along the way.
 */

export const RUN_TOOL = "mcp__run__step";

export type RunArtifact = { label: string; url?: string };

/** Every step of one procedure, folded into the line the bubble shows. */
export type RunProgress = {
  skill: string;
  n: number;
  total: number;
  label: string;
  /** In the order they came out; the reader wants the first one as much as the last. */
  warnings: string[];
  artifacts: RunArtifact[];
};

type RunStep = {
  skill: string;
  n: number;
  total: number;
  label: string;
  warn?: string;
  artifacts: RunArtifact[];
};

function artifactsOf(raw: unknown): RunArtifact[] {
  if (!Array.isArray(raw)) return [];
  const out: RunArtifact[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const { label, url } = item as Record<string, unknown>;
    if (typeof label !== "string" || !label) continue;
    out.push({ label, url: typeof url === "string" && url ? url : undefined });
  }
  return out;
}

/**
 * One `step` call. Returns undefined for anything that isn't the shape we can
 * render, so a payload we don't recognise costs nothing instead of crashing the
 * conversation it appears in.
 */
export function readStep(input: Record<string, unknown>): RunStep | undefined {
  const { skill, n, total, label, warn, artifacts } = input;
  if (typeof skill !== "string" || !skill) return undefined;
  if (typeof n !== "number" || !Number.isFinite(n)) return undefined;
  if (typeof total !== "number" || !Number.isFinite(total) || total < 1) return undefined;
  if (typeof label !== "string" || !label) return undefined;

  return {
    skill,
    n: Math.max(0, Math.round(n)),
    total: Math.round(total),
    label,
    warn: typeof warn === "string" && warn ? warn : undefined,
    artifacts: artifactsOf(artifacts),
  };
}

/**
 * The state of the run in one reply.
 *
 * The last step wins, because that is where the procedure is. Warnings and
 * artifacts accumulate instead — a truncated table reported at step 6 still
 * matters at step 10, which is the whole reason it goes on the bubble and not
 * in the prose.
 *
 * Only the last procedure of the turn is folded: two skills in one reply are
 * two runs, and mixing their warnings would attribute one's problem to the
 * other.
 */
export function runOf(blocks: ContentBlock[]): RunProgress | undefined {
  const steps: RunStep[] = [];
  for (const block of blocks) {
    if (block.type !== "tool_use") continue;
    if ((block as { name?: string }).name !== RUN_TOOL) continue;
    const step = readStep((block as { input?: Record<string, unknown> }).input ?? {});
    if (step) steps.push(step);
  }
  if (steps.length === 0) return undefined;

  const last = steps[steps.length - 1];
  const mine = steps.filter((s) => s.skill === last.skill);

  const warnings: string[] = [];
  const artifacts: RunArtifact[] = [];
  for (const step of mine) {
    if (step.warn && !warnings.includes(step.warn)) warnings.push(step.warn);
    for (const artifact of step.artifacts) {
      const seen = artifacts.some((a) => a.label === artifact.label && a.url === artifact.url);
      if (!seen) artifacts.push(artifact);
    }
  }

  return { skill: last.skill, n: last.n, total: last.total, label: last.label, warnings, artifacts };
}

/**
 * How the run reads right now. Nothing here comes from the agent: `waiting` is
 * a permission the console is holding, `running` is the session state, and the
 * other two are arithmetic on a finished reply.
 *
 * A reply that ends short of `total` is `stopped`, not `failed` — the procedure
 * may have hit an error, or the agent may simply have quit reporting. Saying
 * "falhou" would be inventing the difference.
 */
export type RunState = "running" | "waiting" | "done" | "stopped";

export function runState(run: RunProgress, live: boolean, alert: boolean): RunState {
  if (live) return alert ? "waiting" : "running";
  return run.n >= run.total ? "done" : "stopped";
}
