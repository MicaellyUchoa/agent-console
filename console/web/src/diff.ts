/**
 * Line diff for the side-by-side view.
 *
 * Plain LCS over lines. The inputs here are what a person asked to compare —
 * a payload, a query, a stretch of code — not a repository, so the quadratic
 * table is fine and the result is the one people expect from `diff`.
 */

export type Row = {
  /** Absent on a side that has nothing here, which is how gaps line up. */
  leftNo?: number;
  rightNo?: number;
  left?: string;
  right?: string;
  kind: "same" | "changed" | "added" | "removed";
};

export type DiffResult = {
  rows: Row[];
  added: number;
  removed: number;
  changed: number;
  identical: boolean;
};

/** Guard against a pathological input freezing the tab. */
const MAX_LINES = 4000;

function lcs(a: string[], b: string[]): number[][] {
  const table: number[][] = Array.from({ length: a.length + 1 }, () =>
    new Array<number>(b.length + 1).fill(0),
  );
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      table[i][j] = a[i] === b[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
    }
  }
  return table;
}

export function diffLines(leftText: string, rightText: string): DiffResult {
  const a = leftText.split("\n");
  const b = rightText.split("\n");

  if (leftText === rightText) {
    return {
      rows: a.map((line, i) => ({ leftNo: i + 1, rightNo: i + 1, left: line, right: line, kind: "same" })),
      added: 0,
      removed: 0,
      changed: 0,
      identical: true,
    };
  }

  // Too big to diff properly: show them side by side, unaligned, rather than
  // hanging. Says so through `changed` so the caller can warn.
  if (a.length > MAX_LINES || b.length > MAX_LINES) {
    const rows: Row[] = [];
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      rows.push({
        leftNo: i < a.length ? i + 1 : undefined,
        rightNo: i < b.length ? i + 1 : undefined,
        left: a[i],
        right: b[i],
        kind: a[i] === b[i] ? "same" : "changed",
      });
    }
    return { rows, added: 0, removed: 0, changed: rows.filter((r) => r.kind !== "same").length, identical: false };
  }

  const table = lcs(a, b);
  const rows: Row[] = [];
  let i = 0;
  let j = 0;

  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      rows.push({ leftNo: i + 1, rightNo: j + 1, left: a[i], right: b[j], kind: "same" });
      i++;
      j++;
    } else if (table[i + 1][j] >= table[i][j + 1]) {
      rows.push({ leftNo: i + 1, left: a[i], kind: "removed" });
      i++;
    } else {
      rows.push({ rightNo: j + 1, right: b[j], kind: "added" });
      j++;
    }
  }
  while (i < a.length) rows.push({ leftNo: i + 1, left: a[i++], kind: "removed" });
  while (j < b.length) rows.push({ rightNo: j + 1, right: b[j++], kind: "added" });

  // A run of removals followed by a run of additions is an edited block. Pair
  // them by position — first removed with first added — so each row shows the
  // line and its replacement. Pairing the *last* removed with the *first*
  // added (the obvious one-pass version) lines up unrelated lines and reads as
  // a change that never happened.
  const merged: Row[] = [];
  let k = 0;
  while (k < rows.length) {
    if (rows[k].kind !== "removed") {
      merged.push(rows[k++]);
      continue;
    }
    const removed: Row[] = [];
    while (k < rows.length && rows[k].kind === "removed") removed.push(rows[k++]);
    const added: Row[] = [];
    while (k < rows.length && rows[k].kind === "added") added.push(rows[k++]);

    for (let n = 0; n < Math.max(removed.length, added.length); n++) {
      const l = removed[n];
      const r = added[n];
      if (l && r) {
        merged.push({ leftNo: l.leftNo, rightNo: r.rightNo, left: l.left, right: r.right, kind: "changed" });
      } else {
        merged.push(l ?? r);
      }
    }
  }

  return {
    rows: merged,
    added: merged.filter((r) => r.kind === "added").length,
    removed: merged.filter((r) => r.kind === "removed").length,
    changed: merged.filter((r) => r.kind === "changed").length,
    identical: false,
  };
}

/** Hide long stretches of untouched lines, keeping a few for orientation. */
export function collapse(rows: Row[], context = 3): (Row | { kind: "gap"; count: number })[] {
  const keep = new Set<number>();
  rows.forEach((row, index) => {
    if (row.kind === "same") return;
    for (let k = index - context; k <= index + context; k++) if (k >= 0 && k < rows.length) keep.add(k);
  });

  const out: (Row | { kind: "gap"; count: number })[] = [];
  let hidden = 0;
  rows.forEach((row, index) => {
    if (keep.has(index)) {
      if (hidden > 0) {
        out.push({ kind: "gap", count: hidden });
        hidden = 0;
      }
      out.push(row);
      return;
    }
    hidden++;
  });
  if (hidden > 0) out.push({ kind: "gap", count: hidden });
  return out;
}

/** The tool the agent calls to publish a comparison. */
export const DIFF_TOOL = "mcp__diff__show_diff";
