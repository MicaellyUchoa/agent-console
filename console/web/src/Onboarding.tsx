import { useState } from "react";
import { FeatureList } from "./Settings";
import {
  addSpecialty,
  createCharacter,
  findSimilar,
  installCharacter,
  saveProfile,
  type Profile,
  type Similar,
} from "./profile";
import type { Agent, SessionSummary } from "./types";

type Part = "voce" | "jeito" | "arquivos";

function Text({
  label,
  hint,
  value,
  onChange,
  long,
}: {
  label: string;
  hint?: string;
  value?: string;
  onChange: (v: string) => void;
  long?: boolean;
}) {
  return (
    <label className="pf-field">
      <span>{label}</span>
      {long ? (
        <textarea rows={2} value={value ?? ""} placeholder={hint} onChange={(e) => onChange(e.target.value)} />
      ) : (
        <input value={value ?? ""} placeholder={hint} onChange={(e) => onChange(e.target.value)} />
      )}
    </label>
  );
}

function Choice<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value?: T;
  options: [T, string][];
  onChange: (v: T | undefined) => void;
}) {
  return (
    <div className="pf-field">
      <span>{label}</span>
      <div className="pf-choices">
        {options.map(([id, text]) => (
          <button
            key={id}
            type="button"
            className={value === id ? "pf-choice on" : "pf-choice"}
            onClick={() => onChange(value === id ? undefined : id)}
          >
            {text}
          </button>
        ))}
      </div>
    </div>
  );
}

/** The profile questions, in three parts so the wizard can take one per step. All optional. */
export function ProfileFields({
  part,
  value,
  onChange,
}: {
  part: Part;
  value: Profile;
  onChange: (patch: Partial<Profile>) => void;
}) {
  const set = (key: keyof Profile) => (v: string | undefined) => onChange({ [key]: v ?? "" });
  if (part === "voce")
    return (
      <>
        <Text label="Como você quer ser chamada(o)?" hint="Seu nome" value={value.nome} onChange={set("nome")} />
        <Text label="Profissão" hint="Ex.: engenheira de software, gerente de produto" value={value.profissao} onChange={set("profissao")} />
        <Text
          label="Time e contexto"
          hint="Ex.: squad de Empréstimos; cuido de contratos e cobrança"
          value={value.time}
          onChange={set("time")}
          long
        />
        <Choice
          label="Quanto de tecnologia você usa no dia a dia?"
          value={value.nivelTecnico}
          options={[
            ["nao-tecnico", "Pouco, explique sem jargão"],
            ["tecnico", "Entendo, mas não programo"],
            ["dev", "Programo"],
          ]}
          onChange={set("nivelTecnico")}
        />
        <Text label="Ferramentas que usa" hint="Ex.: Slack, Jira, GitHub, Figma" value={value.ferramentas} onChange={set("ferramentas")} />
        <Text label="Horário de trabalho" hint="Ex.: 9h às 18h, seg a sex" value={value.horario} onChange={set("horario")} />
      </>
    );
  if (part === "jeito")
    return (
      <>
        <Choice
          label="Como prefere as respostas?"
          value={value.respostas}
          options={[
            ["objetivas", "Objetivas, em tópicos"],
            ["completas", "Completas, com contexto"],
          ]}
          onChange={set("respostas")}
        />
        <Text label="Tom" hint="Ex.: direto e informal; sem emoji" value={value.tom} onChange={set("tom")} />
        <Text label="Idioma das respostas" hint="Ex.: português" value={value.idioma} onChange={set("idioma")} />
        <Text
          label="O que os agentes nunca devem fazer?"
          hint="Ex.: mandar mensagem por mim; mexer em produção sem perguntar"
          value={value.nunca}
          onChange={set("nunca")}
          long
        />
        <Text label="Algo mais que ajuda no seu trabalho?" value={value.outros} onChange={set("outros")} long />
      </>
    );
  return (
    <>
      <Choice
        label="Páginas e relatórios que os agentes criam"
        value={value.artefatos}
        options={[
          ["nuvem", "Artefato na nuvem do Claude"],
          ["local", "Arquivo HTML na minha máquina"],
        ]}
        onChange={set("artefatos")}
      />
      <Text
        label="Pasta de conhecimento"
        hint="Ex.: ~/Documents/conhecimento (os agentes leem os .md daqui)"
        value={value.pastaConhecimento}
        onChange={set("pastaConhecimento")}
      />
      <Text
        label="Pasta para o que os agentes geram"
        hint="Ex.: ~/Documents/console (uma subpasta por assunto)"
        value={value.pastaSaida}
        onChange={set("pastaSaida")}
      />
    </>
  );
}

/** Pick who shows in the picker, or find and create a new character. */
export function Characters({
  agents,
  hidden,
  onHiddenChange,
  onAgentsChanged,
  onOpenSession,
}: {
  agents: Agent[];
  hidden: string[];
  onHiddenChange: (hidden: string[]) => void;
  onAgentsChanged: () => void;
  onOpenSession: (session: SessionSummary) => void;
}) {
  const characters = agents.filter((a) => a.displayName);
  const [description, setDescription] = useState("");
  const [similar, setSimilar] = useState<Similar[]>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [adding, setAdding] = useState<string>();
  const [specialty, setSpecialty] = useState("");

  const toggle = (name: string) =>
    onHiddenChange(hidden.includes(name) ? hidden.filter((n) => n !== name) : [...hidden, name]);

  const act = async (work: () => Promise<void>) => {
    setBusy(true);
    setError(undefined);
    try {
      await work();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const use = (s: Similar) =>
    act(async () => {
      if (s.source === "repositório") {
        await installCharacter(s.name);
        onAgentsChanged();
      }
      onHiddenChange(hidden.filter((n) => n !== s.name));
      setSimilar(undefined);
      setDescription("");
    });

  return (
    <div className="chars">
      {characters.length === 0 && <p className="muted">Nenhum personagem ainda. Crie o primeiro abaixo.</p>}
      <div className="chars-grid">
        {characters.map((a) => (
          <div key={a.name} className={hidden.includes(a.name) ? "char" : "char on"}>
            <label className="char-head">
              <input type="checkbox" checked={!hidden.includes(a.name)} onChange={() => toggle(a.name)} />
              <strong>{a.displayName}</strong>
              {a.role === "manager" && <em className="char-role">gestor</em>}
            </label>
            {a.why && (
              <p className="char-why" title={a.description}>
                {a.why}
              </p>
            )}
            {adding === a.name ? (
              <div className="char-add">
                <input
                  autoFocus
                  value={specialty}
                  placeholder="Nova especialidade"
                  onChange={(e) => setSpecialty(e.target.value)}
                  onKeyDown={(e) => e.key === "Escape" && setAdding(undefined)}
                />
                <button
                  className="btn"
                  disabled={busy || !specialty.trim()}
                  onClick={() =>
                    void act(async () => {
                      await addSpecialty(a.name, specialty);
                      setAdding(undefined);
                      setSpecialty("");
                      onAgentsChanged();
                    })
                  }
                >
                  Adicionar
                </button>
              </div>
            ) : (
              <button className="char-plus" onClick={() => (setAdding(a.name), setSpecialty(""))}>
                + especialidade
              </button>
            )}
          </div>
        ))}
      </div>
      {characters.length > 0 && <p className="muted pf-note">Desmarcados somem do seletor, mas ainda atendem quando chamados com @.</p>}

      <div className="char-new">
        <Text
          label="Criar personagem"
          hint="Qual a função? Ex.: preparar minhas 1:1 com o time"
          value={description}
          onChange={(v) => {
            setDescription(v);
            setSimilar(undefined);
          }}
          long
        />
        {!similar && (
          <button
            className="btn"
            disabled={busy || !description.trim()}
            onClick={() => void act(async () => setSimilar(await findSimilar(description)))}
          >
            {busy ? "Procurando…" : "Procurar parecidos"}
          </button>
        )}
        {similar && (
          <div className="char-similar">
            {similar.length === 0 ? (
              <p className="muted">Nenhum personagem parecido, seu ou do repositório.</p>
            ) : (
              <>
                <p className="muted">Já existem personagens para isso:</p>
                {similar.map((s) => (
                  <div key={s.name} className="char-sim">
                    <div>
                      <strong>{s.displayName}</strong> <em className="muted">({s.source})</em>
                      <p className="muted">{s.motivo}</p>
                    </div>
                    <div className="char-sim-actions">
                      <button className="btn" disabled={busy} onClick={() => void use(s)}>
                        {s.source === "repositório" ? "Instalar e usar" : "Usar este"}
                      </button>
                      {s.source === "seu" && (
                        <button
                          className="btn"
                          disabled={busy}
                          onClick={() =>
                            void act(async () => {
                              await addSpecialty(s.name, description);
                              onAgentsChanged();
                              setSimilar(undefined);
                              setDescription("");
                            })
                          }
                        >
                          Somar essa função a ele
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </>
            )}
            <button
              className="btn primary"
              disabled={busy}
              onClick={() => void act(async () => onOpenSession(await createCharacter(description)))}
            >
              {similar.length ? "Nenhum serve, criar com o Chapéu Seletor" : "Criar com o Chapéu Seletor"}
            </button>
          </div>
        )}
      </div>
      {error && <p className="error-text">{error}</p>}
    </div>
  );
}

const STEPS = [
  { id: "voce", title: "Você", intro: "Para os agentes saberem com quem falam. Responda só o que quiser." },
  { id: "jeito", title: "Seu jeito", intro: "Como os agentes devem responder. Tudo opcional." },
  { id: "arquivos", title: "Arquivos", intro: "Onde ficam o que você sabe e o que os agentes produzem, para organizar a máquina." },
  { id: "personagens", title: "Personagens", intro: "Quem aparece no seletor. Dá para criar novos." },
  { id: "funcionalidades", title: "Funcionalidades", intro: "O que fica ligado. Muda a qualquer hora em Ajustes." },
] as const;

/** First run: a few optional questions, each one skippable, all of them editable later in Ajustes. */
export function Onboarding({
  profile,
  agents,
  onAgentsChanged,
  onOpenSession,
}: {
  profile: Profile;
  agents: Agent[];
  onAgentsChanged: () => void;
  onOpenSession: (session: SessionSummary) => void;
}) {
  const [step, setStep] = useState(0);
  const [draft, setDraft] = useState<Profile>(profile);
  const [error, setError] = useState<string>();
  const current = STEPS[step];
  const last = step === STEPS.length - 1;

  const save = async (patch: Partial<Profile>) => {
    try {
      setError(undefined);
      await saveProfile(patch);
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return false;
    }
  };

  const next = async () => {
    if (!(await save({ ...draft, onboarded: last }))) return;
    if (!last) setStep(step + 1);
  };

  return (
    <div className="onb-backdrop">
      <div className="onb" role="dialog" aria-label="Primeira configuração">
        <header className="onb-head">
          <div className="onb-steps">
            {STEPS.map((s, i) => (
              <button key={s.id} className={i === step ? "onb-dot on" : i < step ? "onb-dot done" : "onb-dot"} onClick={() => setStep(i)}>
                {s.title}
              </button>
            ))}
          </div>
          <h1>{step === 0 ? "Bem-vinda(o) ao console" : current.title}</h1>
          <p className="muted">{current.intro}</p>
        </header>

        <div className="onb-body">
          {(current.id === "voce" || current.id === "jeito" || current.id === "arquivos") && (
            <ProfileFields part={current.id} value={draft} onChange={(patch) => setDraft({ ...draft, ...patch })} />
          )}
          {current.id === "jeito" && (
            <p className="muted pf-note">Se você já tem um ~/.claude/CLAUDE.md, ele continua valendo para todos os agentes. Aqui entra só o que faltar.</p>
          )}
          {current.id === "personagens" && (
            <Characters
              agents={agents}
              hidden={draft.ocultos ?? []}
              onHiddenChange={(ocultos) => setDraft({ ...draft, ocultos })}
              onAgentsChanged={onAgentsChanged}
              onOpenSession={(session) => {
                void save({ ...draft, onboarded: true });
                onOpenSession(session);
              }}
            />
          )}
          {current.id === "funcionalidades" && <FeatureList />}
        </div>

        {error && <p className="error-text">{error}</p>}
        <footer className="onb-foot">
          <button className="btn ghost" onClick={() => void save({ onboarded: true })}>
            Configurar depois
          </button>
          <span className="onb-spacer" />
          {step > 0 && (
            <button className="btn" onClick={() => setStep(step - 1)}>
              Voltar
            </button>
          )}
          <button className="btn primary" onClick={() => void next()}>
            {last ? "Concluir" : "Próximo"}
          </button>
        </footer>
      </div>
    </div>
  );
}
