#!/usr/bin/env bash
#
# Retenção das conversas do agent-console: mantém uma janela móvel de 30 dias.
# A mensagem que passou de 30 dias sai, em toda conversa — inclusive nas abertas,
# que continuam abertas só sem o rabo velho. Sai das quatro bases onde uma
# conversa vive: arquivos, tabelas, índice de busca e as imagens que ela citava.
# Quem decide é `src/scripts/prune.ts`; este arquivo é a casca que o cron chama —
# resolve o runtime, segura o lock e sai.
#
#   scripts/prune.sh                  # dry-run: só diz o que apararia
#   scripts/prune.sh --apply          # apara
#   scripts/prune.sh --apply --quiet  # calado quando nada vence (é o do cron)
#   scripts/prune.sh --days=60 --apply
#   scripts/prune.sh --apply --vacuum # devolve o espaço ao disco (pede o servidor parado)
#
# De hora em hora no cron, e não um tique fixo de madrugada, pelo mesmo motivo do
# `backup.sh`: cron não roda tarefa atrasada, e num laptop que dorme às três da
# manhã o tique da madrugada nunca acontece. A cadência não é o tamanho da
# janela — o corte é sempre de 30 dias, e de hora em hora só significa que a
# mensagem que cruzou a linha sai em até uma hora. Sem nada vencido a rodada é
# uma consulta e `--quiet` não escreve linha nenhuma, de modo que o log tem uma
# entrada por vez que algo foi apagado, não vinte e quatro por dia.
#
# Nada disto é perda definitiva enquanto o backup estiver de pé: o espelho do
# `backup.sh` nunca apaga no destino, então a conversa recolhida daqui continua
# na nuvem.
#
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SERVER="$HERE/../server"
LOG_TS="$(date '+%Y-%m-%d %H:%M:%S')"

die() { echo "[$LOG_TS] ERRO: $*" >&2; exit 1; }

[ -d "$SERVER" ] || die "não achei o servidor em $SERVER"

# Nunca duas rodadas ao mesmo tempo: o cron de hora em hora mais um `--vacuum`
# rodado à mão é suficiente para duas tentarem apagar a mesma conversa.
LOCK="/tmp/agent-console-prune.lock"
exec 9>"$LOCK"
flock -n 9 || die "outra limpeza já está rodando (lock: $LOCK)"

# `node:sqlite` ainda é experimental e avisa em stderr a cada boot. Com `--quiet`
# a rodada silenciosa não deve escrever linha nenhuma, e esse aviso sozinho
# encheria o log de vinte e quatro entradas por dia que ninguém vai ler.
export NODE_OPTIONS="${NODE_OPTIONS:-} --disable-warning=ExperimentalWarning"

# O fonte primeiro, o build depois. `dist/` pode estar atrasado em relação ao que
# está escrito, e uma rotina que apaga tem de ser a versão que você leu.
TSX="$SERVER/node_modules/.bin/tsx"
if [ -x "$TSX" ]; then
  exec "$TSX" "$SERVER/src/scripts/prune.ts" "$@"
elif [ -f "$SERVER/dist/scripts/prune.js" ]; then
  exec node "$SERVER/dist/scripts/prune.js" "$@"
else
  die "nem tsx nem dist/scripts/prune.js — rode 'npm install' ou 'npm run build' em $SERVER"
fi
