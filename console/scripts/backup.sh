#!/usr/bin/env bash
#
# Backup das conversas, do quadro e do conhecimento do agent-console.
#
# Two things travel, for two different failure modes:
#   1. A consistent snapshot of the SQLite database, gzipped, overwritten each
#      day — one file, not a history. The database is a projection of the
#      transcripts, which the mirror below keeps and never deletes, so going
#      back to a given day is not what this copy is for: it exists so a dead
#      disk does not cost you the archive.
#   2. An incremental mirror of the transcript files, uploads, avatars and the
#      written knowledge — so the raw source of truth is off this machine.
#      Knowledge matters most here: it is the one thing under ~/.agent-console
#      that exists nowhere else. Transcripts you can lose and survive; a note
#      written to keep it out of a repository has no second copy anywhere.
#
# Safe to run at any time, including while the server is writing: the snapshot
# is taken through SQLite rather than by copying the file, and the mirror never
# deletes on the destination.
#
#   scripts/backup.sh              # run it
#   scripts/backup.sh --dry-run    # show what would happen
#   scripts/backup.sh --if-needed  # run only if today's copy isn't there yet
#
# `--if-needed` is what the hourly cron calls. A fixed nightly tick loses the
# day whenever the machine is asleep at that minute — cron never runs a missed
# job late — and on a laptop that is most nights. Asking "is today already
# backed up?" every hour turns a missed 20:00 into a backup at whatever hour
# the machine happens to be awake. It exits silently when there is nothing to
# do, so the log keeps one entry per day rather than twenty-four.
#
set -uo pipefail

SRC="${AGENT_CONSOLE_HOME:-$HOME/.agent-console}"
# O conhecimento escrito mora junto de agents/skills/tools, não com os dados que
# o console gerou — mas é justamente ele que não existe em nenhum outro lugar,
# então o espelho vai buscá-lo lá.
KNOWLEDGE="$HOME/.claude/knowledge"
# Onde o backup vai parar. O padrão é local, que é melhor que nada e não
# depende de nuvem nenhuma — mas o ponto do backup é sair desta máquina, então
# aponte para uma pasta sincronizada (OneDrive, Drive, Dropbox) exportando
# AGENT_CONSOLE_BACKUP. No WSL, o OneDrive costuma ficar em:
#   /mnt/c/Users/<você>/OneDrive*/Documentos/agent-console
# Onde o backup vai parar, quando não vem do ambiente. O instalador grava aqui a
# pasta que você escolheu — um arquivo de uma linha, fácil de trocar depois sem
# mexer no crontab. A variável de ambiente, se existir, ganha desta.
CONF="${AGENT_CONSOLE_CONF:-$HOME/.agent-console/backup.conf}"
if [ -z "${AGENT_CONSOLE_BACKUP:-}" ] && [ -f "$CONF" ]; then
  # shellcheck disable=SC1090
  . "$CONF"
fi
DEST="${AGENT_CONSOLE_BACKUP:-$HOME/agent-console-backup}"
DRY=""
IF_NEEDED=""
case "${1:-}" in
  --dry-run) DRY="1" ;;
  --if-needed) IF_NEEDED="1" ;;
esac

STAMP="$(date +%Y-%m-%d)"
LOG_TS="$(date '+%Y-%m-%d %H:%M:%S')"

log() { echo "[$LOG_TS] $*"; }
die() { echo "[$LOG_TS] ERRO: $*" >&2; exit 1; }

# --- pre-flight ----------------------------------------------------------
# Fail loudly rather than silently backing up to a path nobody will look at.

[ -d "$SRC" ] || die "origem não existe: $SRC"

DEST_PARENT="$(dirname "$DEST")"
if [ ! -d "$DEST_PARENT" ]; then
  # On the hourly run this is the ordinary "the folder isn't there right now"
  # and the next tick will try again — saying so every hour would bury the
  # entries that matter. A destination that is gone for good still shows up,
  # as the thing you actually notice: no new snapshot.
  [ -n "$IF_NEEDED" ] && exit 0
  die "destino inacessível: $DEST_PARENT
    Se for pasta de nuvem: ela está montada? No WSL o OneDrive só
    aparece com o Windows logado."
fi

# One file, overwritten. The name carries no date, so "has today run?" cannot be
# answered by the file existing — it is answered by when it was last written.
SNAPSHOT="$DEST/db/agent-console.db.gz"

if [ -n "$IF_NEEDED" ] && [ -f "$SNAPSHOT" ] &&
   [ "$(date -r "$SNAPSHOT" +%Y-%m-%d 2>/dev/null)" = "$STAMP" ]; then
  exit 0
fi

if [ -z "$DRY" ]; then
  mkdir -p "$DEST/db" "$DEST/files" || die "não consegui criar $DEST"
fi

# Never let two runs overlap — a slow cloud sync plus a cron tick is enough.
LOCK="/tmp/agent-console-backup.lock"
exec 9>"$LOCK"
flock -n 9 || die "outro backup já está rodando (lock: $LOCK)"

log "origem : $SRC"
log "destino: $DEST"
[ -n "$DRY" ] && log "(dry-run — nada será escrito)"

# --- 1. database snapshot ------------------------------------------------
# `VACUUM INTO` reads through SQLite, so it captures the -wal too and cannot
# tear mid-write. Copying agent-console.db with cp would silently drop
# everything still in the write-ahead log.

DB="$SRC/agent-console.db"
if [ -f "$DB" ]; then
  TMP="$(mktemp -u /tmp/agent-console-XXXXXX.db)"
  if [ -n "$DRY" ]; then
    log "snapshot : $(du -h "$DB" | cut -f1) -> db/agent-console.db.gz (sobrescreve)"
  else
    # Single quotes: SQLite reads a double-quoted value as an identifier, so
    # JSON.stringify here would look like a column name and fail.
    node -e '
      const { DatabaseSync } = require("node:sqlite");
      const db = new DatabaseSync(process.argv[1], { readOnly: true });
      db.exec("VACUUM INTO \x27" + process.argv[2].replace(/\x27/g, "\x27\x27") + "\x27");
      db.close();
    ' "$DB" "$TMP" || die "falha no snapshot do banco"

    # Written beside the target and moved into place, never straight over it.
    # With a history, a run that died mid-gzip cost you one of fourteen copies;
    # with a single file it would cost you the only one, and you would not find
    # out until you needed it.
    gzip -9 -c "$TMP" > "$SNAPSHOT.part" || die "falha ao gravar o snapshot"
    mv -f "$SNAPSHOT.part" "$SNAPSHOT" || die "falha ao publicar o snapshot"
    SIZE="$(du -h "$SNAPSHOT" | cut -f1)"
    rm -f "$TMP"
    log "snapshot : db/agent-console.db.gz ($SIZE)"
  fi
else
  log "snapshot : banco ainda não existe — pulando"
fi

# --- 2. file mirror ------------------------------------------------------
# No --delete: this backup exists so a local problem cannot cost you history,
# and that includes a local problem that deletes things.

if [ -n "$DRY" ]; then
  rsync -rtn --stats "$SRC/sessions" "$SRC/uploads" "$SRC/avatars" "$KNOWLEDGE" "$DEST/files/" 2>/dev/null |
    grep -E "Number of files transferred|Total transferred" | sed 's/^/           /'
else
  # -rt (not -a): a Windows mount on /mnt/c cannot take unix owner/perms, and asking
  # for them makes rsync log an error per file while still copying the data.
  OUT="$(rsync -rt --stats "$SRC/sessions" "$SRC/uploads" "$SRC/avatars" "$KNOWLEDGE" "$DEST/files/" 2>&1)"
  RC=$?
  if [ $RC -ne 0 ]; then
    log "espelho  : rsync terminou com código $RC"
    echo "$OUT" | tail -5 >&2
  else
    NEW="$(echo "$OUT" | grep -m1 'Number of regular files transferred' | grep -oE '[0-9,]+$')"
    log "espelho  : ${NEW:-0} arquivo(s) atualizado(s)"
  fi
fi

# --- 3. o contexto -------------------------------------------------------
#
# Tudo que faz este setup ser o seu, e que até aqui não tinha cópia nenhuma: o
# código do console, o kit, as personas, as skills, as ferramentas, as memórias
# e as settings. É a parte mais valiosa e a menos substituível do conjunto — o
# banco é projeção dos transcripts e se reconstrói; um agente escrito à mão, não.
#
# Duas formas, pelo mesmo motivo que o banco vira snapshot e as conversas viram
# espelho:
#
#   - **Código vira tarball**, sobrescrito. Um espelho que não apaga acumularia
#     arquivo renomeado e arquivo morto para sempre, e restaurar daria um
#     superconjunto que talvez não compile. O tarball é fiel: o que está dentro
#     é o que existe hoje.
#   - **Documentos viram espelho**, que nunca apaga. Persona, skill e memória
#     são texto que você escreveu; perder por engano é o risco que importa, e
#     um arquivo velho sobrando ao lado não machuca ninguém.

# A raiz do kit, deduzida da posição deste script (kit/console/scripts/) — e não
# um caminho fixo, porque cada pessoa instala o kit onde quiser.
KIT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
CODE_ROOT="$(dirname "$KIT_ROOT")"
CODE_DIRS=("$(basename "$KIT_ROOT")")
DOCS=("$HOME/.claude/agents" "$HOME/.claude/skills" "$HOME/.claude/tools")

if [ -n "$DRY" ]; then
  log "contexto : código -> context/codigo.tar.gz · agents, skills, tools, memórias, settings -> context/"
else
  mkdir -p "$DEST/context" || die "não consegui criar $DEST/context"

  # node_modules e dist ficam fora: são reinstaláveis a partir do lock, e
  # sozinhos seriam centenas de MB atravessando a nuvem todo dia.
  present=()
  for name in "${CODE_DIRS[@]}"; do
    [ -d "$CODE_ROOT/$name" ] && present+=("$name")
  done
  if [ ${#present[@]} -gt 0 ]; then
    if tar -czf "$DEST/context/codigo.tar.gz.part" -C "$CODE_ROOT" \
        --exclude=node_modules --exclude=dist --exclude='*.tsbuildinfo' --exclude='.git' \
        "${present[@]}" 2>/dev/null &&
       mv -f "$DEST/context/codigo.tar.gz.part" "$DEST/context/codigo.tar.gz"; then
      log "contexto : context/codigo.tar.gz ($(du -h "$DEST/context/codigo.tar.gz" | cut -f1)) — ${present[*]}"
    else
      rm -f "$DEST/context/codigo.tar.gz.part"
      log "contexto : falha ao empacotar o código"
    fi
  fi

  # A credencial do Claude Code mora em ~/.claude e NUNCA sai daqui: é o login
  # da pessoa, não configuração. O exclude é explícito para que quem editar este
  # script depois não precise saber disso de cabeça.
  rsync -rt --exclude='.credentials.json' --exclude='*credentials*' \
    "${DOCS[@]}" "$DEST/context/" >/dev/null 2>&1 ||
    log "contexto : rsync dos documentos terminou com erro"

  # As memórias moram uma pasta por projeto; achatar tudo num diretório só
  # perderia de qual projeto cada uma é, então a árvore vem preservada.
  rsync -rt --include='*/' --include='memory/***' --exclude='*' \
    "$HOME/.claude/projects/" "$DEST/context/memory/" >/dev/null 2>&1

  cp -f "$HOME/.claude/settings.json" "$DEST/context/settings.json" 2>/dev/null

  log "contexto : $(find "$DEST/context" -type f | wc -l) arquivo(s) em context/"
fi

log "concluído"
