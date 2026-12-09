#!/usr/bin/env python3
"""Acha teste de Kotest que não roda: bloco And(...) com asserção solta dentro.

Em BehaviorSpec, `And("...")` é *container*, não teste. Se você escreve asserção
direto dentro dele, sem um `Then(...)` aninhado, o Kotest descarta o bloco em
silêncio — a suíte fica verde, o contador de testes fica menor, e ninguém percebe
que aquela verificação nunca correu. Mesma coisa vale para `Given` e `When`.

Este script varre .kt e lista os blocos suspeitos: container sem nenhum leaf
(`Then`/`should`/`test`) dentro. Conta chaves ignorando as que estão em string ou
comentário, então aguenta template string e lambda aninhado.

Uso:  python3 kotest-and-sem-then.py <dir-ou-arquivo> [...]
      python3 kotest-and-sem-then.py ~/projects/minha-api/IntegrationTest
      python3 kotest-and-sem-then.py . --all          # inclui Given e When também

Saída: arquivo:linha  <descrição do bloco>       (vazio = nada suspeito)

Depois de corrigir, confirme pelo contador do Kotest: "Executed N tests" tem que
subir. É a única prova de que o bloco passou a existir.

Feito para: auditar suíte de integração atrás de asserção morta; usado quando um teste "passa" mas a verificação não aparece no log.
"""
import re
import sys
from pathlib import Path

LEAF = re.compile(r'\b(Then|should|test|it)\s*\(')
DEFAULT_CONTAINERS = ('And',)
ALL_CONTAINERS = ('And', 'Given', 'When')


def strip_noise(line, in_block_comment):
    """Devolve a linha sem string, char e comentário — só o que conta chave."""
    out = []
    i = 0
    in_str = False
    in_char = False
    while i < len(line):
        two = line[i:i + 2]
        if in_block_comment:
            if two == '*/':
                in_block_comment = False
                i += 2
                continue
            i += 1
            continue
        if in_str:
            if line[i] == '\\':
                i += 2
                continue
            if line[i] == '"':
                in_str = False
            i += 1
            continue
        if in_char:
            if line[i] == '\\':
                i += 2
                continue
            if line[i] == "'":
                in_char = False
            i += 1
            continue
        if two == '//':
            break
        if two == '/*':
            in_block_comment = True
            i += 2
            continue
        if line[i] == '"':
            in_str = True
            i += 1
            continue
        if line[i] == "'":
            in_char = True
            i += 1
            continue
        out.append(line[i])
        i += 1
    return ''.join(out), in_block_comment


def scan(path, containers):
    lines = path.read_text(encoding='utf-8', errors='replace').splitlines()
    opener = re.compile(r'\b(' + '|'.join(containers) + r')\s*\(')
    findings = []
    open_blocks = []
    in_block_comment = False
    for number, raw in enumerate(lines, start=1):
        clean, in_block_comment = strip_noise(raw, in_block_comment)
        starts_here = bool(opener.search(clean))
        has_leaf = bool(LEAF.search(clean))
        for block in open_blocks:
            if number > block['line'] and has_leaf:
                block['leaf'] = True
        delta = clean.count('{') - clean.count('}')
        if starts_here and '{' in clean:
            open_blocks.append({
                'line': number,
                'label': raw.strip(),
                'depth': delta,
                'leaf': False
            })
            for block in open_blocks[:-1]:
                block['depth'] += delta
        else:
            for block in open_blocks:
                block['depth'] += delta
        still_open = []
        for block in open_blocks:
            if block['depth'] <= 0:
                if not block['leaf']:
                    findings.append((block['line'], block['label']))
            else:
                still_open.append(block)
        open_blocks = still_open
    return findings


def main():
    args = [a for a in sys.argv[1:] if not a.startswith('--')]
    containers = ALL_CONTAINERS if '--all' in sys.argv else DEFAULT_CONTAINERS
    if not args:
        print(__doc__.split('Uso:')[1].split('Saída:')[0].strip())
        return 2
    files = []
    for arg in args:
        target = Path(arg).expanduser()
        files.extend(sorted(target.rglob('*.kt')) if target.is_dir() else [target])
    total = 0
    for path in files:
        for line, label in scan(path, containers):
            print(f'{path}:{line}  {label}')
            total += 1
    print(f'--- {total} bloco(s) sem leaf dentro ---', file=sys.stderr)
    return 1 if total else 0


if __name__ == '__main__':
    sys.exit(main())
