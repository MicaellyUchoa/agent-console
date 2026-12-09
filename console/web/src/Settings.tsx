import { useCallback, useEffect, useState } from "react";
import { switchFeature, useFeatures, type FeatureState } from "./features";
import { Characters, ProfileFields } from "./Onboarding";
import {
  declineShare,
  fetchShare,
  previewShare,
  publishShare,
  saveProfile,
  setShareTarget,
  useProfile,
  type Preview,
  type Profile,
  type ShareRequest,
  type ShareState,
} from "./profile";
import type { Agent, SessionSummary } from "./types";

/** Every optional feature, what it does, and its switch. */
export function FeatureList() {
  const { list } = useFeatures();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState<string>();

  if (!list) return <p className="muted sw-empty">Lendo os ajustes…</p>;
  const groups = [...new Set(list.map((f) => f.group))];

  const flip = (f: FeatureState) => {
    setBusy(f.id);
    setError(undefined);
    switchFeature(f.id, !f.chosen)
      .catch((err: Error) => setError(err.message))
      .finally(() => setBusy(undefined));
  };

  return (
    <>
      {error && <p className="error-text">{error}</p>}
      {groups.map((group) => (
        <section key={group} className="settings-group">
          <h3>{group}</h3>
          {list
            .filter((f) => f.group === group)
            .map((f) => (
              <div key={f.id} className={f.on ? "feature on" : "feature"}>
                <div className="feature-text">
                  <strong>{f.name}</strong>
                  <p>{f.description}</p>
                  <p className="feature-notes muted">
                    {f.applies === "new-sessions" && <span>vale para conversas abertas depois da mudança</span>}
                    {f.chosen && f.blocked && <span className="feature-blocked">{f.blocked}</span>}
                  </p>
                </div>
                <button
                  role="switch"
                  aria-checked={f.chosen}
                  aria-label={f.name}
                  className={f.chosen ? "switch on" : "switch"}
                  disabled={busy === f.id}
                  onClick={() => flip(f)}
                >
                  <span className="switch-knob" />
                </button>
              </div>
            ))}
        </section>
      ))}
    </>
  );
}

function ProfileSection({ profile }: { profile: Profile }) {
  const [draft, setDraft] = useState(profile);
  const [state, setState] = useState<"" | "salvando" | "salvo" | string>("");
  useEffect(() => setDraft(profile), [profile]);
  const change = (patch: Partial<Profile>) => {
    setDraft({ ...draft, ...patch });
    setState("");
  };
  const save = () => {
    setState("salvando");
    saveProfile(draft)
      .then(() => setState("salvo"))
      .catch((err: Error) => setState(err.message));
  };
  return (
    <div className="pf-form">
      <div className="pf-columns">
        <fieldset className="pf-group">
          <legend>Sobre você</legend>
          <ProfileFields part="voce" value={draft} onChange={change} />
        </fieldset>
        <fieldset className="pf-group">
          <legend>Seu jeito</legend>
          <ProfileFields part="jeito" value={draft} onChange={change} />
        </fieldset>
        <fieldset className="pf-group">
          <legend>Arquivos</legend>
          <ProfileFields part="arquivos" value={draft} onChange={change} />
        </fieldset>
      </div>
      <div className="pf-actions pf-sticky">
        <button className="primary" onClick={save} disabled={state === "salvando"}>
          Salvar
        </button>
        <span className="muted">
          {state === "salvo" ? "Salvo. Vale para as próximas conversas." : state === "salvando" ? "Salvando…" : state}
        </span>
      </div>
    </div>
  );
}

export function useShare() {
  const [share, setShare] = useState<ShareState>();
  const reload = useCallback(() => {
    fetchShare()
      .then(setShare)
      .catch(() => undefined);
  }, []);
  useEffect(() => {
    reload();
    const timer = setInterval(reload, 60_000);
    window.addEventListener("focus", reload);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", reload);
    };
  }, [reload]);
  return { share, reload };
}

const STATE_LABEL = { publicado: "publicado", mudou: "mudou desde a publicação", novo: "não publicado" };

function SharePanel({ share, reload }: { share?: ShareState; reload: () => void }) {
  const [repo, setRepo] = useState(share?.target?.repo ?? "");
  const [branch, setBranch] = useState(share?.target?.branch ?? "");
  const [code, setCode] = useState(false);
  const [chars, setChars] = useState<string[]>([]);
  const [preview, setPreview] = useState<Preview>();
  const [texts, setTexts] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string>();
  useEffect(() => {
    if (share?.target) {
      setRepo(share.target.repo);
      setBranch(share.target.branch);
    }
  }, [share?.target?.repo, share?.target?.branch]);

  if (!share) return <p className="muted">Lendo…</p>;
  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setMessage(undefined);
    try {
      await work();
    } catch (err) {
      setMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };
  const codeNew = share.code.head && share.code.head !== share.code.publishedHead;
  const newFeatures = share.items.filter((i) => i.kind === "funcionalidade" && i.state !== "publicado");
  const showCode = codeNew || newFeatures.length > 0;
  const characters = share.items.filter((i) => i.kind === "personagem");
  const pendingChars = characters.filter((i) => i.state !== "publicado");
  const publishedCount = characters.length - pendingChars.length;
  // O que já foi marcado pode ter sido publicado e sumido da lista; não sobe escondido.
  const request: ShareRequest = {
    codigo: code && showCode,
    personagens: chars.filter((id) => pendingChars.some((i) => i.id === id)),
    textos: texts,
  };
  const review = async () => {
    const next = await previewShare(request);
    setTexts({ ...texts, ...Object.fromEntries(next.characters.map((c) => [c.name, c.public])) });
    setPreview(next);
  };

  return (
    <div className="share">
      <div className="share-target">
        <label className="pf-field">
          <span>Repositório</span>
          <input value={repo} placeholder="dono/nome" onChange={(e) => setRepo(e.target.value)} />
        </label>
        <label className="pf-field">
          <span>Branch</span>
          <input value={branch} placeholder="nome/sua-branch" onChange={(e) => setBranch(e.target.value)} />
        </label>
        <button
          disabled={busy || (repo === share.target?.repo && branch === share.target?.branch)}
          className="btn"
          onClick={() => void run(async () => (await setShareTarget(repo, branch), reload()))}
        >
          Salvar destino
        </button>
      </div>
      <p className="muted pf-note">
        Cada publicação é um commit novo nessa branch, sem o histórico local. Conversas, perfil, tokens e tudo de
        ~/.agent-console nunca sobem.
      </p>

      {share.target && (
        <>
          {showCode && (
            <label className="share-row">
              <input type="checkbox" checked={code} onChange={(e) => (setCode(e.target.checked), setPreview(undefined))} />
              <span>
                <strong>Código do console</strong>
                <span className="muted">
                  {" "}
                  {codeNew ? "tem mudanças não publicadas" : "igual ao publicado"}
                  {share.code.dirty && ", e há edições não commitadas (ficam de fora)"}
                  {newFeatures.length > 0 && `. Funcionalidades fora do repo: ${newFeatures.map((f) => f.name).join(", ")}`}
                </span>
              </span>
            </label>
          )}
          {pendingChars.map((i) => (
            <label key={i.id} className="share-row">
              <input
                type="checkbox"
                checked={chars.includes(i.id)}
                onChange={() => {
                  setPreview(undefined);
                  setChars(chars.includes(i.id) ? chars.filter((c) => c !== i.id) : [...chars, i.id]);
                }}
              />
              <span>
                <strong>{i.name}</strong> <span className="muted">{STATE_LABEL[i.state]}</span>
              </span>
            </label>
          ))}
          {!showCode && pendingChars.length === 0 && (
            <p className="muted">
              {share.code.dirty
                ? "O que está commitado já foi publicado. Há edições não commitadas no código: elas só sobem depois de um commit."
                : "Tudo publicado."}
            </p>
          )}
          {publishedCount > 0 && (
            <p className="muted pf-note">
              {publishedCount} {publishedCount === 1 ? "personagem já publicado" : "personagens já publicados"}, sem mudança.
            </p>
          )}
          <div className="pf-actions">
            <button
              className="btn"
              disabled={busy || (!request.codigo && !request.personagens?.length)}
              onClick={() => void run(review)}
            >
              {busy && !preview ? "Conferindo…" : "Revisar o que vai subir"}
            </button>
          </div>
        </>
      )}

      {preview && (
        <div className="share-preview">
          <p>
            <strong>{preview.files.length} arquivo(s)</strong> para {preview.target.repo} na branch {preview.target.branch}.
          </p>
          {preview.findings.length === 0 ? (
            <p className="muted">Nada privado encontrado.</p>
          ) : (
            <ul className="share-findings">
              {preview.findings.map((f, n) => (
                <li key={n} className={f.blocks ? "blocks" : ""}>
                  <code>{f.file}</code> {f.problem}
                  {f.blocks && " (impede a publicação)"}
                </li>
              ))}
            </ul>
          )}
          {preview.characters.map((c) => (
            <div key={c.name} className="share-character">
              <strong>{c.name}</strong>
              <span className="muted"> sobe só a versão pública; o arquivo aqui não muda</span>
              <div className="share-compare">
                <label className="pf-field">
                  <span>Como está aqui</span>
                  <textarea readOnly value={c.original} />
                </label>
                <label className="pf-field">
                  <span>O que vai subir (pode editar)</span>
                  <textarea
                    value={texts[c.name] ?? c.public}
                    onChange={(e) => setTexts({ ...texts, [c.name]: e.target.value })}
                  />
                </label>
              </div>
            </div>
          ))}
          {preview.characters.length > 0 && (
            <button className="btn" disabled={busy} onClick={() => void run(review)}>
              Revisar de novo depois de editar
            </button>
          )}
          <button
            className="primary"
            disabled={busy || preview.blocked}
            onClick={() =>
              void run(async () => {
                const done = await publishShare(request);
                setPreview(undefined);
                setTexts({});
                setChars([]);
                setCode(false);
                setMessage(`Publicado: ${done.url}`);
                reload();
              })
            }
          >
            {busy ? "Publicando…" : "Publicar"}
          </button>
        </div>
      )}
      {message && <p className={message.startsWith("Publicado") ? "muted" : "error-text"}>{message}</p>}
    </div>
  );
}

/**
 * Asks once about each character or feature that appeared after sharing was set
 * up: publish it, or never ask again.
 */
export function ShareAsk({ share, reload, onReview }: { share?: ShareState; reload: () => void; onReview: () => void }) {
  const ask = share?.items.find((i) => i.ask);
  if (!ask) return null;
  const what = ask.kind === "personagem" ? `Personagem novo: ${ask.name}` : `Funcionalidade nova: ${ask.name}`;
  const where = share?.target ? `no ${share.target.repo}` : "no GitHub";
  return (
    <div className="share-ask">
      <span>
        {what}. Quer disponibilizar {where}?
      </span>
      <button className="btn" onClick={onReview}>
        Revisar e publicar
      </button>
      <button className="btn ghost" onClick={() => void declineShare(ask.kind, ask.id).then(reload)}>
        Não
      </button>
    </div>
  );
}

export function Settings({
  agents,
  share,
  reloadShare,
  onAgentsChanged,
  onOpenSession,
}: {
  agents: Agent[];
  share?: ShareState;
  reloadShare: () => void;
  onAgentsChanged: () => void;
  onOpenSession: (session: SessionSummary) => void;
}) {
  const profile = useProfile();
  const pending = share?.items.filter((i) => i.ask).length ?? 0;
  const sections = [
    ["ajustes-voce", "Você"],
    ["ajustes-personagens", "Personagens"],
    ["ajustes-github", pending ? `GitHub (${pending})` : "GitHub"],
    ["ajustes-funcionalidades", "Funcionalidades"],
  ];
  return (
    <div className="settings">
      <aside className="settings-nav" aria-label="Seções dos ajustes">
        <h1>Ajustes</h1>
        <nav>
          {sections.map(([id, label]) => (
            <a key={id} href={`#${id}`} onClick={(e) => (e.preventDefault(), document.getElementById(id)?.scrollIntoView({ behavior: "smooth" }))}>
              {label}
            </a>
          ))}
        </nav>
        <p className="muted settings-where">
          Tudo fica só nesta máquina, em <code>~/.agent-console</code>, e muda sem reiniciar.
        </p>
        <button className="btn ghost" onClick={() => void saveProfile({ onboarded: false })}>
          Refazer a primeira configuração
        </button>
      </aside>

      <div className="settings-body">
      <section className="settings-section" id="ajustes-voce">
        <h2>Você</h2>
        {profile ? <ProfileSection profile={profile} /> : <p className="muted">Lendo…</p>}
      </section>

      <section className="settings-section" id="ajustes-personagens">
        <h2>Personagens</h2>
        <Characters
          agents={agents}
          hidden={profile?.ocultos ?? []}
          onHiddenChange={(ocultos) => void saveProfile({ ocultos })}
          onAgentsChanged={() => (onAgentsChanged(), reloadShare())}
          onOpenSession={onOpenSession}
        />
      </section>

      <section className="settings-section" id="ajustes-github">
        <h2>GitHub</h2>
        <SharePanel share={share} reload={reloadShare} />
      </section>

      <section className="settings-section" id="ajustes-funcionalidades">
        <h2>Funcionalidades</h2>
        <div className="feature-columns">
          <FeatureList />
        </div>
      </section>
      </div>
    </div>
  );
}
