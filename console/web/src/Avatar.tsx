import { useEffect, useRef, useState } from "react";
import { avatarUrl, deleteAvatar, putAvatar } from "./api";
import { toAvatarDataUrl } from "./images";

/**
 * Stable per-agent colour, so an agent without a picture still looks like
 * itself. Case-folded first: `cj` in the conversation list and `CJ` signing a
 * task on the board are the same agent and must not get two colours.
 */
export function avatarColor(name: string): string {
  const key = name.toLowerCase();
  let hash = 0;
  for (let i = 0; i < key.length; i += 1) hash = (hash * 31 + key.charCodeAt(i)) % 360;
  return `hsl(${hash} 44% 38%)`;
}

/**
 * The initial is always drawn; the picture, if there is one, covers it. That
 * way a missing avatar is a non-event — no flash, no layout shift, no probing
 * request before the render.
 */
export function Avatar({
  name,
  size = 44,
  nonce = 0,
}: {
  name: string;
  size?: number;
  nonce?: number;
}) {
  const [shown, setShown] = useState(true);

  useEffect(() => setShown(true), [name, nonce]);

  return (
    <span
      className="avatar"
      style={{ background: avatarColor(name), width: size, height: size, fontSize: size / 2.4 }}
    >
      {name.slice(0, 1).toUpperCase()}
      {shown && (
        <img
          className="avatar-img"
          src={avatarUrl(name, nonce)}
          alt=""
          onError={() => setShown(false)}
        />
      )}
    </span>
  );
}

/**
 * The header avatar, with the picture behind it editable. Keyed by agent, so
 * changing cj's face changes it in every conversation with cj.
 */
export function AvatarEditor({
  agent,
  nonce,
  size = 32,
  onChanged,
  onError,
}: {
  agent: string;
  nonce: number;
  size?: number;
  onChanged: () => void;
  onError: (message: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => setOpen(false), [agent]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    const onClick = () => setOpen(false);
    window.addEventListener("keydown", onKey);
    window.addEventListener("click", onClick);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("click", onClick);
    };
  }, [open]);

  const run = async (task: () => Promise<void>) => {
    setBusy(true);
    try {
      await task();
      onChanged();
    } catch (error) {
      onError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
      setOpen(false);
    }
  };

  const onPick = (file: File | undefined) => {
    if (!file) return;
    void run(async () => putAvatar(agent, await toAvatarDataUrl(file)));
  };

  return (
    <div className="avatar-edit" onClick={(e) => e.stopPropagation()}>
      <button
        className="avatar-button"
        title={`Picture for ${agent}`}
        disabled={busy}
        onClick={() => setOpen((v) => !v)}
      >
        <Avatar name={agent} size={size} nonce={nonce} />
        <span className="avatar-pen">✎</span>
      </button>

      {open && (
        <div className="menu">
          <button onClick={() => input.current?.click()}>Change picture…</button>
          <button onClick={() => run(() => deleteAvatar(agent))}>Remove picture</button>
        </div>
      )}

      <input
        ref={input}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/gif"
        hidden
        onChange={(e) => {
          onPick(e.target.files?.[0]);
          e.target.value = "";
        }}
      />
    </div>
  );
}
