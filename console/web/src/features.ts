import { useEffect, useState } from "react";

/**
 * The switches from the Ajustes tab, shared by every component that hides
 * itself when its feature is off. One fetch, one list of listeners: flipping a
 * switch updates the whole page at once, and a minute's poll catches a switch
 * flipped in another tab.
 */

export type FeatureState = {
  id: string;
  group: string;
  name: string;
  description: string;
  applies: "live" | "new-sessions";
  requires?: string[];
  chosen: boolean;
  on: boolean;
  blocked?: string;
};

let current: FeatureState[] | undefined;
const listeners = new Set<(list: FeatureState[]) => void>();

function publish(list: FeatureState[]): void {
  current = list;
  listeners.forEach((l) => l(list));
}

export async function loadFeatures(): Promise<void> {
  try {
    const response = await fetch("/api/features");
    if (response.ok) publish(await response.json());
  } catch {
    /* server restarting: keep the last answer */
  }
}

export async function switchFeature(id: string, on: boolean): Promise<void> {
  const response = await fetch(`/api/features/${encodeURIComponent(id)}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ on }),
  });
  const body = await response.json();
  if (!response.ok) throw new Error(body.error ?? `não salvou (${response.status})`);
  publish(body);
}

let polling = false;
function startPolling(): void {
  if (polling) return;
  polling = true;
  void loadFeatures();
  setInterval(() => void loadFeatures(), 60_000);
  window.addEventListener("focus", () => void loadFeatures());
}

export function useFeatures(): { list: FeatureState[] | undefined; on: (id: string) => boolean } {
  const [list, setList] = useState(current);
  useEffect(() => {
    startPolling();
    listeners.add(setList);
    return () => void listeners.delete(setList);
  }, []);
  // Until the first answer, everything shows as before: no flash of a stripped console.
  return { list, on: (id) => list?.find((f) => f.id === id)?.on ?? true };
}
