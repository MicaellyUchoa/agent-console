#!/usr/bin/env bash
#
# Acha, instala e sobe o agent-console — e, acima de tudo, não mexe no que já
# está no ar.
#
#   console.sh            # o caminho normal: status, e sobe se estiver fora
#   console.sh status     # só o retrato, sem tocar em nada
#   console.sh install    # só as dependências
#   console.sh up         # só subir
#   console.sh logs       # o fim do log de quem está rodando
#
# **Um console no ar tem sessões vivas dentro dele.** Um agente em memória, um
# turno no meio do caminho, uma pergunta de permissão esperando resposta — nada
# disso está em disco. Então "subir" começa perguntando se já está no ar, e a
# resposta sim termina o assunto: imprime o link e sai. Reiniciar por reflexo
# custaria trabalho de verdade, e é o erro que esta ordem existe para evitar.
#
# Este script mora com a skill, e não no repositório do console, porque precisa
# funcionar antes de o console existir.
#
set -uo pipefail

PORT="${CONSOLE_PORT:-${PORT:-4317}}"
WEB="${WEB_PORT:-5317}"
LINK="http://localhost:$WEB"
STATE="${AGENT_CONSOLE_HOME:-$HOME/.agent-console}"
LOG="$STATE/dev.log"

say() { echo "$*"; }
die() { echo "ERRO: $*" >&2; exit 1; }

# --- onde está o console -------------------------------------------------
# Na ordem em que a resposta é confiável: o que a pessoa apontou, depois o kit em
# que este script está (ou de dentro do qual foi chamado), depois as convenções de
# pasta de código, e só então uma busca. A busca é o último recurso e é limitada em
# profundidade — varrer o home inteiro para achar um package.json é lento, e a essa
# altura já custou mais que perguntar.
#
# Os dois primeiros existem por causa de uma máquina nova: quem recebe o kit abre o
# Claude Code *dentro dele* e roda a skill, e nesse momento não há nada em
# `$HOME/agent-console` para achar. Sem eles a busca decide, e a busca pode achar
# outra cópia — foi assim que uma árvore antiga já ganhou de um kit atual.
subir_procurando() {
  # Sobe de `$1` até a raiz, oferecendo cada ancestral e o `console/` dentro dele.
  # Anda por diretório em vez de contar `../..` porque a profundidade do script
  # muda quando ele é copiado do kit para `~/.claude/skills`.
  local dir="$1"
  while [ -n "$dir" ] && [ "$dir" != "/" ]; do
    echo "$dir/console"
    echo "$dir"
    dir="$(dirname "$dir")"
  done
}

find_console() {
  # Convenções comuns de onde as pessoas guardam código, e não o layout de uma
  # pessoa só: quem clonou noutro lugar cai na busca no fim. `AGENT_CONSOLE_DIR`
  # vem primeiro porque é a única resposta que não é chute.
  local candidates=("${AGENT_CONSOLE_DIR:-}")
  local aqui
  aqui="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  while read -r c; do candidates+=("$c"); done < <(subir_procurando "$aqui")
  while read -r c; do candidates+=("$c"); done < <(subir_procurando "$PWD")
  local base
  for base in "$HOME" "$HOME/other_projects" "$HOME/projects" "$HOME/Projects" \
              "$HOME/dev" "$HOME/code" "$HOME/src" "$HOME/repos" "$HOME/work"; do
    candidates+=("$base/agent-console" "$base/agent-console-kit/console")
  done
  local dir
  for dir in "${candidates[@]}"; do
    [ -n "$dir" ] && [ -f "$dir/package.json" ] &&
      grep -q '"name": *"agent-console"' "$dir/package.json" 2>/dev/null && {
      echo "$dir"
      return 0
    }
  done

  local found
  found="$(find "$HOME" -maxdepth 4 -name package.json -not -path '*/node_modules/*' \
    -exec grep -l '"name": *"agent-console"' {} + 2>/dev/null | head -1)"
  [ -n "$found" ] && echo "$(dirname "$found")" && return 0
  return 1
}

DIR="$(find_console)" || DIR=""

# --- onde está o kit -----------------------------------------------------
# O kit é a pasta distribuível: o `console/` que este script sobe, as skills que o
# Claude Code lê de `.claude/skills`, as ferramentas, e o `install.sh` que põe tudo
# no lugar. Achá-lo é o que permite a uma máquina nova instalar-se sozinha — quem
# recebe o kit abre o Claude Code dentro dele e pede o console, e não deveria
# precisar de um passo no terminal antes disso.
find_kit() {
  local raiz dir
  for raiz in "$([ -n "$DIR" ] && dirname "$DIR")" \
              "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)" "$PWD"; do
    [ -n "$raiz" ] || continue
    dir="$raiz"
    while [ -n "$dir" ] && [ "$dir" != "/" ]; do
      [ -f "$dir/install.sh" ] && [ -d "$dir/.claude/skills/agent-console" ] &&
        { echo "$dir"; return 0; }
      dir="$(dirname "$dir")"
    done
  done
  return 1
}
KIT="$(find_kit)" || KIT=""

# A skill no nível do usuário é o que faz `/agent-console` valer fora do kit. Ela
# existir é o sinal de que o `install.sh` já rodou nesta máquina.
SKILL_INSTALADA="${CLAUDE_HOME:-$HOME/.claude}/skills/agent-console"

# O executável, se já foi gerado. O `.ico` fica na mesma pasta e não é ele.
exe_path() {
  [ -n "$DIR" ] || return 1
  local bin
  bin="$(ls -1 "$DIR/dist/agent-console"* 2>/dev/null | grep -v '\.ico$' | head -1)"
  [ -n "$bin" ] && echo "$bin"
}

# --- o que está de pé ----------------------------------------------------

# No ar *e é o console*: uma porta ocupada por outra coisa é um problema
# diferente de um console rodando, e tratar as duas igual faria o script subir
# uma segunda instância que morre calada no bind.
api_up() { curl -fsS -m 2 "http://127.0.0.1:$PORT/api/health" 2>/dev/null | grep -q '"ok":true'; }
web_up() { curl -fsS -m 2 -o /dev/null "http://127.0.0.1:$WEB/" 2>/dev/null; }
port_busy() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null && exec 3>&- && return 0 || return 1; }

deps_ok() {
  [ -n "$DIR" ] &&
    [ -x "$DIR/node_modules/.bin/concurrently" ] &&
    [ -x "$DIR/server/node_modules/.bin/tsx" ] &&
    [ -x "$DIR/web/node_modules/.bin/vite" ]
}

node_major() { command -v node >/dev/null && node -p 'process.versions.node.split(".")[0]' 2>/dev/null; }

# Cópia recente vale mais que configuração declarada. Dois dias de folga porque o
# cron é de hora em hora com guarda diária: uma máquina desligada no fim de
# semana volta com o último snapshot de sexta, e isso não é um problema.
backup_state() {
  local log="$STATE/backup.log" last
  if [ -f "$log" ]; then
    last="$(grep -a 'concluído' "$log" | tail -1 | sed -n 's/^\[\([0-9-]\{10\}\).*/\1/p')"
    if [ -n "$last" ]; then
      local age
      age=$(( ( $(date +%s) - $(date -d "$last" +%s 2>/dev/null || echo 0) ) / 86400 ))
      [ "$age" -le 2 ] && { echo "ok (última cópia: $last)"; return; }
      echo "sem cópia desde $last — o destino ainda existe?"
      return
    fi
  fi
  [ -f "$STATE/backup.conf" ] || [ -n "${AGENT_CONSOLE_BACKUP:-}" ] &&
    { echo "configurado, mas nenhuma cópia no log ainda"; return; }
  echo "não configurado"
}

status() {
  local major agents
  major="$(node_major)"
  agents=$(ls "$HOME"/.claude/agents/*.md 2>/dev/null | wc -l)

  say "dir=${DIR:-NÃO ACHEI}"
  say "kit=${KIT:-NÃO ACHEI}"
  # Instalado significa: as skills e as ferramentas do kit estão em ~/.claude, e
  # portanto valem em qualquer pasta. Sem isso o console pode até subir daqui de
  # dentro, mas `/agent-console` só existe enquanto a sessão estiver no kit.
  say "instalado=$([ -d "$SKILL_INSTALADA" ] && echo sim || echo "não — o install.sh ainda não rodou nesta máquina")"
  say "node=${major:-ausente}$([ -n "$major" ] && [ "$major" -ge 22 ] 2>/dev/null && echo " ok" || echo " PRECISA 22+")"
  say "deps=$(deps_ok && echo ok || echo faltam)"
  say "credencial=$([ -f "$HOME/.claude/.credentials.json" ] || [ -n "${ANTHROPIC_API_KEY:-}" ] && echo ok || echo FALTA)"
  # Os dois que decidem se existe executável com ícone: o bun compila, o python3
  # desenha. Nenhum dos dois é usado para subir em modo dev, e é por isso que eles
  # aparecem no retrato em vez de só estourarem no meio de um build.
  say "bun=$(bun --version 2>/dev/null || echo "FALTA — é ele que compila o executável")"
  say "python3=$(python3 -V 2>/dev/null | cut -d" " -f2 || echo "FALTA — é ele que desenha o ícone")"
  say "executavel=$(exe_path || echo "não gerado")"
  say "agentes=$agents$([ "$agents" -eq 0 ] && echo " NENHUM — o seletor abre vazio")"
  say "servidor=$(api_up && echo "no ar" || { port_busy "$PORT" && echo "porta $PORT ocupada por outra coisa"; } || echo fora)"
  say "web=$(web_up && echo "no ar" || { port_busy "$WEB" && echo "porta $WEB ocupada por outra coisa"; } || echo fora)"
  say "link=$LINK"
  # Opcionais: não impedem de subir, e é útil saber que estão de fora.
  #
  # O backup é respondido pelo log e não pelo arquivo de conf, porque a pergunta
  # que interessa é "meus dados estão sendo copiados?" — e o `backup.sh` tem um
  # destino padrão embutido, então ele roda há meses em máquinas que nunca
  # escreveram um `backup.conf`. Responder "não configurado" ali faria a skill
  # cobrar uma coisa que já funciona.
  say "backup=$(backup_state)"
  say "retencao=$(crontab -l 2>/dev/null | grep -q 'prune.sh' && echo agendada || echo "não agendada")"
  say "webhook=$([ -f "$STATE/notify.conf" ] || [ -n "${AGENT_CONSOLE_NOTIFY_WEBHOOK:-}" ] && echo configurado || echo "não configurado")"
}

install() {
  [ -n "$DIR" ] || die "não achei o console. Clone o repositório ou rode o install.sh do kit."
  local major
  major="$(node_major)"
  [ -n "$major" ] || die "node não encontrado (precisa de 22+ — o console guarda tudo em node:sqlite)."
  [ "$major" -ge 22 ] || die "node $major encontrado; o console precisa do 22 ou mais novo."

  # `npm install`, nunca `npm ci`: o SDK traz o binário do Claude Code como
  # optionalDependency por plataforma, e o lock versionado não tem a entrada de
  # todas — `ci` recusaria o lock num Mac.
  say "instalando dependências em $DIR (npm install, workspaces)…"
  (cd "$DIR" && npm install --no-fund --no-audit) || die "npm install falhou"
  deps_ok || die "npm install terminou mas os binários não apareceram — veja o erro acima"
  say "dependências ok"
}

up() {
  if api_up && web_up; then
    say "já está no ar — $LINK"
    # As portas são da máquina, não do diretório que achamos. Um console
    # respondendo sem origem localizada é resposta boa — a pessoa pediu para
    # abrir o console, e ele está aberto — mas dizer só "está no ar" ao lado de
    # um `dir=NÃO ACHEI` deixaria o retrato se contradizendo.
    [ -n "$DIR" ] || say "  (não achei o diretório de origem; ele responde de todo jeito)"
    return 0
  fi

  [ -n "$DIR" ] || die "não achei o console. Clone o repositório ou rode o install.sh do kit."

  # Meio no ar é pior que fora: um servidor vivo com o front morto (ou o
  # contrário) significa que subir de novo vai brigar por uma das portas. Dizer
  # qual metade está de pé é o que deixa a pessoa decidir.
  if api_up || web_up; then
    say "atenção: só metade está no ar — servidor=$(api_up && echo sim || echo não) web=$(web_up && echo sim || echo não)"
    say "derrube o que sobrou antes de subir de novo (pgrep -af 'tsx watch|vite'), ou use portas livres:"
    say "  CONSOLE_PORT=4318 WEB_PORT=5318 $0 up"
    return 1
  fi
  for p in "$PORT" "$WEB"; do
    port_busy "$p" && die "porta $p está ocupada por outra coisa. Use CONSOLE_PORT/WEB_PORT."
  done

  deps_ok || install

  mkdir -p "$STATE"
  # Um `up` por vez: dois em paralelo dariam duas árvores de processo brigando
  # pelas mesmas portas, e a que perdesse morreria dentro do log da outra.
  exec 9>"/tmp/agent-console-up.lock"
  flock -n 9 || die "outro 'up' já está rodando"

  say "subindo em $DIR (log: $LOG)…"
  # `setsid` e não só `&`: sem uma sessão nova, o console morre junto com o
  # terminal (ou com a conversa) que o levantou, e o link que acabou de ser
  # impresso pararia de funcionar sozinho.
  ( cd "$DIR" && setsid env PORT="$PORT" WEB_PORT="$WEB" BACKEND_URL="http://localhost:$PORT" \
      npm run dev >>"$LOG" 2>&1 & )

  # Espera as duas metades. O front leva mais que o servidor, e o servidor
  # responde antes de terminar de indexar o conhecimento — que é de propósito.
  local waited=0
  while [ "$waited" -lt 90 ]; do
    api_up && web_up && { say "no ar — $LINK"; return 0; }
    sleep 2
    waited=$((waited + 2))
  done

  say "não subiu em ${waited}s. Fim do log:"
  tail -25 "$LOG" | sed 's/^/  /'
  return 1
}

# --- gerar o executável ---------------------------------------------------
#
# O executável não é distribuído pronto: ele é gerado aqui, na máquina de quem
# vai usar. Isso troca um problema grande por um pequeno. Distribuir binário
# significa assiná-lo, ou conviver com SmartScreen e Gatekeeper bloqueando um
# arquivo baixado da internet; compilado localmente, o arquivo nunca atravessou
# a rede e nada disso acontece. E há um motivo técnico junto: o Bun só embute
# ícone e esconde o terminal quando está compilando *no* Windows, então compilar
# no destino é também o único jeito de o `.exe` sair inteiro.
#
# Esta função detecta e reporta; ela não instala o Bun nem responde perguntas.
# Quem conversa é a skill, dentro do Claude Code — bash não pergunta bem.
build() {
  [ -n "$DIR" ] || die "não achei o console. Rode a instalação antes de gerar o executável."

  if ! command -v bun >/dev/null 2>&1; then
    say "bun=NÃO ACHEI"
    say "  é o bun que compila o executável, e ele instala por usuário, sem sudo:"
    case "$(uname -s)" in
      Darwin|Linux) say "    curl -fsSL https://bun.sh/install | bash" ;;
      *)            say '    powershell -c "irm bun.sh/install.ps1 | iex"' ;;
    esac
    return 1
  fi
  say "bun=$(bun --version)"

  # Compilar não encosta em quem está no ar: escreve num arquivo novo e pronto.
  # Por isso `build` não exige o console parado, ao contrário de quase tudo mais
  # que mexe nesta árvore.
  say "compilando em $DIR…"
  if ! (cd "$DIR" && npm run compile >/dev/null 2>&1); then
    say "! a compilação falhou. Rode à mão para ver o erro:"
    say "    (cd $DIR && npm run compile)"
    return 1
  fi

  local bin
  bin="$(ls -1 "$DIR/dist/agent-console"* 2>/dev/null | grep -v '\.ico$' | head -1)"
  [ -n "$bin" ] || { say "! compilou mas não achei o executável em $DIR/dist"; return 1; }
  say "executavel=$bin"
  say "tamanho=$(du -h "$bin" | cut -f1)"

  # Sob WSL o binário é de Linux mas quem clica está no Windows. O atalho é o que
  # atravessa essa fronteira, e gerá-lo aqui evita que a pessoa termine com um
  # executável que ela não sabe como abrir.
  if [ -n "${WSL_DISTRO_NAME:-}" ] && [ -x "$DIR/scripts/windows-app.sh" ]; then
    if AGENT_CONSOLE_BIN="$bin" bash "$DIR/scripts/windows-app.sh" >/dev/null 2>&1; then
      say "atalho=criado na área de trabalho e no menu Iniciar"
    else
      say "atalho=falhou — rode à mão: AGENT_CONSOLE_BIN=$bin bash $DIR/scripts/windows-app.sh"
    fi
  fi

  return 0
}

# --- a instalação inteira ------------------------------------------------
# `install` acima é só `npm install` — o suficiente para subir em modo dev nesta
# árvore. `setup` é a instalação do kit: skills e ferramentas em ~/.claude, o guia
# do conhecimento, as dependências, o executável e o atalho com ícone. É o que
# transforma "recebi uma pasta" em "tenho um programa", e existe aqui para que o
# Claude Code possa fazê-lo de dentro do kit, sem passo no terminal antes.
setup() {
  [ -n "$KIT" ] || die "não achei o kit (a pasta com install.sh ao lado de .claude/skills). Abra o Claude Code dentro dele, ou clone o kit."

  # Os dois pré-requisitos que o `install.sh` não instala sozinho, checados antes
  # em vez de no meio: sem eles a compilação falha depois de dez passos já feitos,
  # e o que sobra é uma instalação pela metade com uma mensagem genérica.
  local falta=""
  command -v bun >/dev/null 2>&1 || falta="bun"
  command -v python3 >/dev/null 2>&1 || falta="${falta:+$falta e }python3"
  if [ -n "$falta" ]; then
    say "falta=$falta"
    command -v bun >/dev/null 2>&1 || case "$(uname -s)" in
      Darwin|Linux) say "  bun (roda e compila o console):  curl -fsSL https://bun.sh/install | bash" ;;
      *)            say '  bun (roda e compila o console):  powershell -c "irm bun.sh/install.ps1 | iex"' ;;
    esac
    command -v python3 >/dev/null 2>&1 ||
      say "  python3 (desenha o ícone, sem nenhuma outra dependência): instale pelo gerenciador do sistema"
    say "pergunte antes de instalar: é uma mudança na máquina de quem pediu, não sua."
    return 2
  fi

  mkdir -p "$STATE"
  local log="$STATE/install.log"
  say "instalando o kit de $KIT (log: $log)…"
  # Sem tty: o install.sh detecta e segue sem travar em `read` — não pergunta do
  # bun (já garantido acima) nem do backup, e diz no fim o que ficou de fora.
  if bash "$KIT/install.sh" "$@" 2>&1 | tee "$log"; then
    say "instalado=sim"
  else
    say "! a instalação falhou. Fim do log:"
    tail -20 "$log" | sed 's/^/  /'
    return 1
  fi

  local bin
  bin="$(exe_path)" && { say "executavel=$bin"; say "tamanho=$(du -h "$bin" | cut -f1)"; } ||
    say "executavel=não gerado — veja o log"
  return 0
}

case "${1:-auto}" in
  status)  status ;;
  install) install ;;
  up)      up ;;
  setup)   shift; setup "$@" ;;
  build)   build ;;
  logs)    [ -f "$LOG" ] && tail -"${2:-40}" "$LOG" || say "sem log em $LOG" ;;
  auto)    status; echo; up ;;
  *)       die "uso: $0 [status|setup|install|up|build|logs|auto]" ;;
esac
