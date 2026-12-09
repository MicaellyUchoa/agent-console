# Conhecimento

Investigações, decisões e armadilhas que valem para além de uma conversa.

Mora aqui — **fora dos repositórios das apps** — de propósito. Conhecimento dentro do repo
morre junto com o repo: entra no diff de PR que não tem nada a ver, some quando alguém clona
noutra máquina, e não dá para fazer backup sem arrastar a app inteira junto. `~/.claude/`
é a unidade que se copia: skills, tools, agents, memória e isto.

O console indexa esta pasta e a deixa buscável de qualquer diretório, com
`search_knowledge`. É a primeira raiz do índice, e a fonte aparece como
`[conhecimento]`.

## O que entra aqui

| Entra | Não entra |
|---|---|
| Como um fluxo se comporta de verdade, com evidência | Contrato de endpoint → uma skill de referência |
| Por que um bug acontece e como reproduzir | Um fato curto e acionável → memória (`projects/*/memory/`) |
| Decisão tomada e as alternativas descartadas | Passo a passo de procedimento → uma skill |
| Armadilha de ambiente que custou tempo | O que o código já diz sozinho |

A régua: se para responder de novo você teria que **reinvestigar**, escreva aqui. Se bastaria
ler o código, não escreva — vai apodrecer e mentir daqui a três meses.

## Nome do arquivo

`<serviço-ou-área>-<assunto>.md`, em kebab-case. O prefixo importa: num diretório único e plano,
`refresh-de-contrato.md` não diz de quem é.

```
pagamentos-timeout-do-provedor.md
cadastro-limite-de-slots.md
```

## Forma

Sem frontmatter. Começa com `# Título` e uma linha dizendo a quem serve e a partir de quando.
Depois, o que ajudar — mas três coisas fazem a diferença entre um doc útil e um doc bonito:

- **Data e origem.** "Escrito em AAAA-MM-DD a partir do caso X" — quem lê precisa saber a
  validade do que está lendo.
- **Separar medido de deduzido.** O que você observou, e o que você concluiu. Não misture.
- **Uma seção do que continua em aberto.** É o que impede a próxima pessoa de refazer o
  caminho que já se provou sem saída — e o que impede você de fingir que fechou.

Referências de código com `arquivo:linha`. Elas envelhecem: confira antes de citar como fato.

## Um aviso sobre o que você escreve aqui

Investigação boa costuma citar caso real: id de contrato, id de cliente, host de ambiente.
Isso é útil e é o que torna o doc reproduzível — mas faz desta pasta um lugar com dado
sensível. Se um dia você versionar seu `~/.claude` em git, que seja repositório privado.
