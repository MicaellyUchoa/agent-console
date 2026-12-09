#!/usr/bin/env bash
#
# Instala o kit: skills, ferramentas e as dependências do console.
#
# Personagem nenhum vem aqui, nem o gestor de tarefas — quem cria é a skill
# `agent-console`, dentro do Claude Code, perguntando quem você quer.
#
# A regra desta instalação é uma só: **nada é sobrescrito**. Se você já tem uma
# skill, um agente ou uma ferramenta com o mesmo nome, o seu fica e o do kit é
# pulado, com aviso. Quem instala isto já tem um ~/.claude com trabalho dentro,
# e um instalador que apaga configuração alheia é um instalador que ninguém roda
# duas vezes.
#
#   ./install.sh              # instala
#   ./install.sh --dry-run    # mostra o que faria, sem escrever
#   ./install.sh --force      # sobrescreve o que colidir (pede confirmação)
#
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CLAUDE="${CLAUDE_HOME:-$HOME/.claude}"

# A janela de retenção, num lugar só. Ela aparece na linha do cron e no texto que
# o fecho imprime, e dois números que precisam concordar acabam discordando.
DIAS="${AGENT_CONSOLE_DIAS:-30}"

DRY=""
FORCE=""
case "${1:-}" in
  --dry-run) DRY=1 ;;
  --force)   FORCE=1 ;;
  "")        ;;
  *) echo "uso: $0 [--dry-run|--force]" >&2; exit 2 ;;
esac

say()  { echo "  $*"; }
head_() { echo; echo "$*"; }

installed=0
skipped=0

# Copia preservando o que já existe. `$1` origem, `$2` destino.
place() {
  local src="$1" dest="$2" label="$3"
  if [ -e "$dest" ] && [ -z "$FORCE" ]; then
    say "· $label — já existe, mantido"
    skipped=$((skipped + 1))
    return
  fi
  if [ -n "$DRY" ]; then
    say "+ $label"
    installed=$((installed + 1))
    return
  fi
  mkdir -p "$(dirname "$dest")"
  cp -r "$src" "$dest"
  say "+ $label"
  installed=$((installed + 1))
}

# --- pré-requisitos ------------------------------------------------------

# O Node continua necessário, mas por outro motivo que antes. Ele deixou de ser
# o runtime do servidor — quem executa o console é o Bun — e ficou como o que
# instala as dependências e compila a interface: npm e Vite rodam nele.
command -v node >/dev/null || { echo "ERRO: node não encontrado (npm e Vite rodam nele)." >&2; exit 1; }
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [ "$NODE_MAJOR" -lt 20 ]; then
  echo "ERRO: node $NODE_MAJOR encontrado; o Vite precisa do 20 ou mais novo." >&2
  exit 1
fi

# O Bun é o runtime do servidor e o que compila o executável. Ele instala por
# usuário, sem sudo, e é isto que o console executa em `npm run dev`.
#
# Oferecido aqui em vez de deixado como instrução no fim, pela mesma razão do
# backup: um pré-requisito que depende de alguém lembrar é um pré-requisito que
# metade das instalações não vai ter. Só pergunta com terminal de verdade —
# instalação por pipe segue adiante e avisa.
if ! command -v bun >/dev/null 2>&1; then
  BUN_CMD='curl -fsSL https://bun.sh/install | bash'
  case "$(uname -s)" in
    MINGW*|MSYS*|CYGWIN*) BUN_CMD='powershell -c "irm bun.sh/install.ps1 | iex"' ;;
  esac
  if [ -t 0 ] && [ -z "$DRY" ]; then
    read -r -p "bun não encontrado — é ele que roda o console. Instalar agora? [S/n] " ok
    case "${ok:-s}" in
      s|S|y|Y)
        if eval "$BUN_CMD" >/dev/null 2>&1 && [ -x "$HOME/.bun/bin/bun" ]; then
          export PATH="$HOME/.bun/bin:$PATH"
          echo "  + bun $(bun --version)"
        else
          echo "  ! a instalação do bun falhou. Rode à mão:  $BUN_CMD" >&2
        fi ;;
      *) echo "  · pulado. Sem bun o console não sobe:  $BUN_CMD" ;;
    esac
  else
    echo "  aviso: bun não encontrado — é ele que roda o console."
    echo "         instale antes de subir:  $BUN_CMD"
  fi
fi
# O python3 desenha o ícone, e é a única coisa que o `scripts/icon.py` precisa —
# ele não usa PIL nem ImageMagick, só o `zlib` da biblioteca padrão. Avisado aqui
# porque o `npm run compile` chama o `icon.py` no primeiro passo (`prepare:dist`):
# sem python3 a compilação morre antes de compilar nada, e a mensagem que sobra é
# um "a compilação falhou" que não diz o que fazer.
if ! command -v python3 >/dev/null 2>&1; then
  echo "  aviso: python3 não encontrado — é ele que desenha o ícone do executável."
  echo "         sem ele o console instala e sobe, mas o 'npm run compile' falha."
fi

# O SDK não pede chave: ele usa a credencial que o Claude Code já gravou. Sem
# ela, tudo instala e nada funciona — a sessão morre no primeiro turno, com um
# erro de autenticação que não diz o que fazer. Melhor avisar aqui.
if [ ! -f "$HOME/.claude/.credentials.json" ] && [ -z "${ANTHROPIC_API_KEY:-}" ]; then
  say "aviso: não achei credencial do Claude Code nem ANTHROPIC_API_KEY."
  say "       rode 'claude' uma vez e faça login antes de subir o console."
fi

if [ -n "$FORCE" ]; then
  # Com terminal, pergunta. Sem terminal — chamado pelo Claude, por um pipe ou em
  # CI — um `read` leria EOF e cancelaria calado, que é o pior dos três desfechos:
  # parece ter rodado. Então exige que a permissão venha explícita no ambiente, e
  # quem pergunta à pessoa é quem chamou.
  if [ -t 0 ]; then
    read -r -p "--force sobrescreve agentes/skills seus que tenham o mesmo nome. Continuar? [s/N] " ok
    [ "$ok" = "s" ] || { echo "cancelado."; exit 0; }
  elif [ -z "${AGENT_CONSOLE_FORCE_OK:-}" ]; then
    echo "ERRO: --force sem terminal para confirmar. Ele sobrescreve agentes e skills" >&2
    echo "       seus que tenham o mesmo nome. Se é isso que você quer:" >&2
    echo "         AGENT_CONSOLE_FORCE_OK=1 $0 --force" >&2
    exit 2
  fi
fi
[ -n "$DRY" ] && say "(dry-run — nada será escrito)"

# --- agentes -------------------------------------------------------------
#
# **Nenhum personagem vem no pacote, nem o gestor.** Um agente com personagem só
# funciona quando a voz é de alguém que *você* reconhece, e um time herdado da
# máquina de outra pessoa vira só nome estranho no seletor. Antes o gestor era a
# exceção — vinha pronto, chamado Gus — e a exceção não se sustentava: quem
# instalava ficava com um personagem que não escolheu no papel mais falado do
# console.
#
# O que vem é o papel, em `templates/`. Quem cria é a skill `agent-console`,
# dentro do Claude Code, porque é lá que se pode escrever uma persona e perguntar
# a quem instala quem ela quer. Bash não faz isso, e fingir que faz produziria um
# arquivo com voz de ninguém.

head_ "Agentes"
existing=$(ls "$CLAUDE"/agents/*.md 2>/dev/null | wc -l)
manager=$(grep -l "^role: manager" "$CLAUDE"/agents/*.md 2>/dev/null | head -1)

if [ -n "$manager" ]; then
  say "· gestor de tarefas: $(basename "${manager%.md}") — mantido"
elif [ "$existing" -gt 0 ]; then
  say "· $existing agente(s) seu(s), nenhum marcado como gestor de tarefas"
else
  say "· nenhum agente ainda"
fi
say "  os personagens são seus: rode /agent-console no Claude Code e ele pergunta"
say "  quem você quer — um gestor de tarefas e os devs do time."

# --- skills --------------------------------------------------------------

head_ "Skills"
# As skills moram em `.claude/skills/` dentro do kit, e não em `skills/`, porque é
# de lá que o Claude Code as lê como skills de projeto. É isso que faz
# `/agent-console` existir no primeiro segundo dentro desta pasta — antes de
# qualquer instalação, e portanto antes de haver quem rode este arquivo. Aqui elas
# só são copiadas para o nível do usuário, para valerem fora do kit também.
for dir in "$HERE"/.claude/skills/*/; do
  name="$(basename "$dir")"
  place "${dir%/}" "$CLAUDE/skills/$name" "$name"
done

# --- ferramentas ---------------------------------------------------------

head_ "Ferramentas"
for file in "$HERE"/tools/*; do
  [ -f "$file" ] || continue
  name="$(basename "$file")"
  place "$file" "$CLAUDE/tools/$name" "$name"
done

# --- conhecimento --------------------------------------------------------
# A pasta existe desde a instalação, e não só no primeiro boot do console: um
# agente mandado escrever aqui precisa achar um diretório, não um motivo para
# cair de volta no repositório em que ele está. Só o guia entra — o conteúdo é
# de quem usa.

head_ "Conhecimento"
[ -n "$DRY" ] || mkdir -p "$CLAUDE/knowledge"
say "+ pasta knowledge/ (é onde o conhecimento novo nasce)"
place "$HERE/knowledge/README.md" "$CLAUDE/knowledge/README.md" "guia do que escrever aqui"

# --- console -------------------------------------------------------------

head_ "Console"
# `npm install`, e não `npm ci`: o SDK traz o executável do Claude Code como
# optionalDependency por plataforma (são oito), e um lock gerado no Linux não
# tem a entrada do Mac. `npm ci` recusaria o lock; `npm install` acrescenta a
# desta máquina. A versão do SDK está cravada no package.json, então isso não
# abre a porta para vir uma diferente.
if [ -n "$DRY" ]; then
  say "+ npm install em $HERE/console"
else
  if (cd "$HERE/console" && npm install --silent >/dev/null 2>&1); then
    say "+ dependências instaladas"
  else
    say "! npm install falhou — rode à mão em $HERE/console"
  fi
fi


# --- o executável --------------------------------------------------------
#
# Gerado aqui, e não deixado como sugestão no fim. A razão é a mesma do backup:
# um passo que depende de a pessoa lembrar é um passo que metade das instalações
# não vai ter — e sem ele o que sobra é um console que só abre por terminal, que
# é exatamente o que o executável existe para evitar.
#
# Compilar no destino também é o que faz o `.exe` do Windows sair com ícone e sem
# terminal preto: as flags que fazem isso, o Bun só aceita rodando no Windows.

EXECUTAVEL=""
ONDE_ATALHO=""
head_ "Executável"
if ! grep -q '"compile"' "$HERE/console/package.json" 2>/dev/null; then
  say "· esta versão do console não gera executável: ela roda em modo dev."
  say "    abra pelo Claude Code com /agent-console, ou: cd $HERE/console && npm run dev"
elif [ -n "$DRY" ]; then
  say "+ compilaria o executável e criaria o ícone"
elif ! command -v bun >/dev/null 2>&1; then
  say "· sem bun — não dá para compilar. Depois de instalá-lo:"
  say "    cd $HERE/console && npm run compile && bash scripts/atalho.sh"
else
  if (cd "$HERE/console" && npm run compile >/dev/null 2>&1); then
    EXECUTAVEL="$(ls -1 "$HERE"/console/dist/agent-console* 2>/dev/null | grep -v '\.ico$' | head -1 || true)"
    say "+ executável: $(du -h "$EXECUTAVEL" 2>/dev/null | cut -f1)"
    # Onde o ícone ficou é o `atalho.sh` que responde, e não uma segunda detecção
    # de plataforma aqui — que é o jeito de a mensagem discordar do que foi feito.
    ONDE_ATALHO="$(bash "$HERE/console/scripts/atalho.sh" "$EXECUTAVEL" 2>/dev/null | sed -n 's/^atalho=//p')"
    if [ -z "$ONDE_ATALHO" ]; then
      say "! não consegui criar o ícone. Rode à mão:"
      say "    bash $HERE/console/scripts/atalho.sh"
    fi
  else
    say "! a compilação falhou. Rode à mão para ver o erro:"
    say "    (cd $HERE/console && npm run compile)"
  fi
fi

# --- backup --------------------------------------------------------------
#
# Perguntado aqui, e não deixado como instrução no fim: um backup que depende de
# a pessoa lembrar de configurar depois é um backup que não existe. A pergunta
# custa dez segundos e é a diferença entre ter cópia e ter intenção.
#
# Só pergunta com terminal de verdade — instalação por pipe ou em CI segue
# adiante em silêncio em vez de travar num `read` que ninguém vai responder.

CONF="$HOME/.agent-console/backup.conf"

suggest_dirs() {
  # Candidatos por plataforma, só os que existem de fato — e sem repetir, porque
  # dois globs podem casar a mesma pasta (Documents/Documentos) e uma lista com
  # a mesma opção duas vezes faz quem escolhe duvidar da diferença.
  {
    for c in \
      /mnt/c/Users/*/OneDrive*/Documento* \
      /mnt/c/Users/*/OneDrive*/Documents \
      "$HOME/Library/CloudStorage"/OneDrive*/Documents \
      "$HOME/Library/CloudStorage"/GoogleDrive*/* \
      "$HOME/Dropbox" "$HOME/Nextcloud" "$HOME/Insync"; do
      [ -d "$c" ] && echo "$c"
    done
  } | awk '!seen[$0]++'
}

head_ "Backup"

if [ -f "$CONF" ] && [ -z "$FORCE" ]; then
  say "· já configurado ($(grep -m1 -oE '"[^"]+"' "$CONF" | tr -d '"')) — mantido"
elif [ -n "$DRY" ]; then
  say "+ perguntaria onde guardar o backup"
elif [ ! -t 0 ]; then
  say "· sem terminal interativo — pulei. Configure depois com:"
  say "    echo 'AGENT_CONSOLE_BACKUP=\"/sua/pasta\"' > $CONF"
else
  echo
  say "O backup leva o banco, as conversas, o conhecimento e o seu código para"
  say "fora desta máquina. Aponte para uma pasta que sincroniza com a nuvem."
  echo

  n=0
  options=()
  while IFS= read -r dir; do
    [ -z "$dir" ] && continue
    n=$((n + 1)); options+=("$dir/agent-console")
    printf "    %d) %s/agent-console\n" "$n" "$dir"
  done < <(suggest_dirs)

  n=$((n + 1)); local_opt=$n; options+=("$HOME/agent-console-backup")
  printf "    %d) %s  (local — melhor que nada, mas não sai da máquina)\n" "$n" "$HOME/agent-console-backup"
  n=$((n + 1)); other_opt=$n
  printf "    %d) outro caminho\n" "$n"
  n=$((n + 1)); skip_opt=$n
  printf "    %d) configurar depois\n" "$n"
  echo
  read -r -p "  Onde? [1-$n] " choice

  DEST_CHOICE=""
  if [ "$choice" = "$skip_opt" ]; then
    say "· deixado para depois — grave em $CONF quando decidir"
  elif [ "$choice" = "$other_opt" ]; then
    read -r -p "  Caminho completo: " DEST_CHOICE
  elif [ "$choice" -ge 1 ] 2>/dev/null && [ "$choice" -le "${#options[@]}" ]; then
    DEST_CHOICE="${options[$((choice - 1))]}"
  else
    say "! não entendi \"$choice\" — deixando para depois"
  fi

  if [ -n "$DEST_CHOICE" ]; then
    parent="$(dirname "$DEST_CHOICE")"
    if [ ! -d "$parent" ]; then
      say "! $parent não existe — não gravei. Crie a pasta e rode de novo."
    else
      mkdir -p "$HOME/.agent-console"
      printf 'AGENT_CONSOLE_BACKUP="%s"\n' "$DEST_CHOICE" > "$CONF"
      say "+ backup vai para $DEST_CHOICE"

      # A guarda de hora em hora, e não um tique fixo à noite: cron não roda
      # tarefa atrasada, e a máquina costuma estar dormindo no horário marcado.
      LINE="0 * * * * $HERE/console/scripts/backup.sh --if-needed >> \$HOME/.agent-console/backup.log 2>&1"
      if crontab -l 2>/dev/null | grep -qF "console/scripts/backup.sh"; then
        say "· cron do backup já existia — mantido"
      else
        read -r -p "  Agendar de hora em hora (recupera o dia se a máquina dormir)? [S/n] " yn
        if [ "$yn" = "n" ] || [ "$yn" = "N" ]; then
          say "· sem agendamento. Para agendar depois:"
          say "    (crontab -l 2>/dev/null; echo '$LINE') | crontab -"
        elif (crontab -l 2>/dev/null; echo "$LINE") | crontab - 2>/dev/null; then
          say "+ agendado de hora em hora"
        else
          say "! não consegui escrever no crontab. Faça à mão:"
          say "    (crontab -l 2>/dev/null; echo '$LINE') | crontab -"
        fi
      fi
    fi
  fi
fi

head_ "Retenção"

# Opt-in, e o padrão é não: das coisas que este instalador faz, esta é a única
# que apaga. Quem quiser tem que dizer que quer.
# `--days=30` escrito aqui e não deixado no padrão do script: a janela é a
# política, e política se lê no crontab sem precisar abrir o código.
PRUNE_LINE="30 * * * * $HERE/console/scripts/prune.sh --apply --quiet --days=$DIAS >> \$HOME/.agent-console/prune.log 2>&1"
if crontab -l 2>/dev/null | grep -qF "console/scripts/prune.sh"; then
  say "· cron da retenção já existia — mantido"
elif [ -n "$DRY" ]; then
  say "+ perguntaria se quer apagar conversas paradas há mais de $DIAS dias"
elif [ ! -t 0 ]; then
  say "· sem terminal interativo — pulei. Para ligar depois:"
  say "    (crontab -l 2>/dev/null; echo '$PRUNE_LINE') | crontab -"
else
  echo
  say "O arquivo cresce, e mensagem de dois meses atrás custa disco sem responder"
  say "pergunta nenhuma. A rotina mantém uma janela móvel de $DIAS dias: a mensagem"
  say "que passou disso sai — dos arquivos, das tabelas, do índice de busca e das"
  say "imagens que ela citava. Vale também para conversa aberta, que continua"
  say "aberta só sem o rabo velho; quando a conversa inteira vence, ela sai."
  say "Conhecimento, quadro de tarefas e avatares nunca entram, e a memória do"
  say "agente não é tocada: essa vem da sessão do SDK, em ~/.claude."
  [ -f "$CONF" ] && say "Com o backup ligado, o que sai daqui continua na cópia da nuvem."
  echo
  read -r -p "  Ligar a limpeza automática? [s/N] " yn
  if [ "$yn" = "s" ] || [ "$yn" = "S" ]; then
    if (crontab -l 2>/dev/null; echo "$PRUNE_LINE") | crontab - 2>/dev/null; then
      say "+ retenção de $DIAS dias agendada"
      say "  veja antes o que ela pegaria: $HERE/console/scripts/prune.sh"
    else
      say "! não consegui escrever no crontab. Faça à mão:"
      say "    (crontab -l 2>/dev/null; echo '$PRUNE_LINE') | crontab -"
    fi
  else
    say "· sem limpeza automática — nada será apagado."
    say "  Quando quiser, veja o que ela pegaria e depois ligue:"
    say "    $HERE/console/scripts/prune.sh"
    say "    (crontab -l 2>/dev/null; echo '$PRUNE_LINE') | crontab -"
  fi
fi

# --- resumo --------------------------------------------------------------

# O fecho diz o que *ficou configurado*, e não o que a pessoa poderia fazer. A
# diferença importa: uma lista de comandos opcionais no fim de uma instalação é
# uma lista que ninguém executa, e quem lê fica sem saber se o backup está de pé
# ou não. Aqui cada linha é um fato desta máquina — e quando algo não ficou
# configurado, é isso que a linha diz.
#
# E não há "ou à mão, abra o localhost": o executável e a skill são os dois
# caminhos. O `npm run dev` continua existindo para quem mexe no código do
# console, e está documentado no README de lá, que é onde essa pessoa procura.

resumo_backup() {
  local destino
  if [ -f "$HOME/.agent-console/backup.conf" ]; then
    destino="$(sed -n 's/.*AGENT_CONSOLE_BACKUP="\?\([^"]*\)"\?.*/\1/p' "$HOME/.agent-console/backup.conf" | head -1)"
  fi
  if [ -n "${destino:-}" ]; then
    printf '  Backup: as conversas, o quadro e o conhecimento são copiados para\n'
    printf '      %s\n' "$destino"
    printf '      de hora em hora, guardando os últimos dias. Para mudar a pasta,\n'
    printf '      peça ao Claude: "muda a pasta de backup do console".\n'
  else
    printf '  Backup: não configurado — nada está sendo copiado.\n'
    printf '      Para ligar, peça ao Claude: "configura o backup do console".\n'
  fi
}

resumo_retencao() {
  if crontab -l 2>/dev/null | grep -qF "console/scripts/prune.sh"; then
    printf '  Limpeza: conversa com mais de %s dias é apagada — das tabelas, da busca\n' "$DIAS"
    printf '      e dos arquivos. Roda de hora em hora, e vale para conversa aberta\n'
    printf '      também, que segue aberta sem o rabo velho. Para mudar o prazo,\n'
    printf '      peça ao Claude: "muda a retenção do console para N dias".\n'
  else
    printf '  Limpeza: não agendada — as conversas crescem sem limite.\n'
    printf '      Para ligar, peça ao Claude: "liga a retenção do console".\n'
  fi
}

resumo_executavel() {
  if [ -z "$EXECUTAVEL" ]; then
    printf '  O console abre pelo Claude Code: /agent-console\n'
    printf '      (o executável não foi gerado — veja a seção acima)\n'
    return
  fi
  if [ -z "$ONDE_ATALHO" ]; then
    printf '  O executável está em %s\n' "$EXECUTAVEL"
    printf '      (o ícone não pôde ser criado — veja a seção acima)\n'
    return
  fi
  printf '  Tem um ícone "Agent Console" para clicar, %s.\n' "$ONDE_ATALHO"
  printf '      Ele sobe o console e abre a janela sozinho — sem terminal.\n'
}

head_ "Pronto: $installed instalado(s), $skipped mantido(s) como estava(m)."
echo
resumo_executavel
echo
resumo_backup
echo
resumo_retencao
cat <<EOF

  Falta uma coisa, e é a que dá vida ao resto: os personagens. No Claude Code,

      /agent-console

  e peça o time que você quer — um gestor de tarefas e os devs. Eles são seus, e
  por isso não vêm no pacote: um agente com voz de alguém que você não reconhece
  é só um nome estranho no seletor.

      "cria um agente da Ellen Ripley"
      "quero um agente que seja um mentor paciente e odeia atalho"

EOF
