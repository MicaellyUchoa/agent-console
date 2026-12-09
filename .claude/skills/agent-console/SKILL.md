---
name: agent-console
description: Instala e abre o agent-console. Numa máquina nova, roda a instalação inteira do kit sem passo no terminal — skills, ferramentas, dependências, executável e atalho com ícone — e termina entregando o ícone para clicar. Se já está instalado, sobe e devolve o link; se já está no ar, só devolve o link. Também cria os personagens do time quando ainda não há nenhum. Use quando o usuário quiser instalar, abrir, subir ou iniciar o console de agentes. Triggers: "instala o agent-console", "acabei de clonar o kit", "instala isso aqui", "sobe o console", "abre o agent-console", "inicia o console", "start the console", "o console está no ar?", "qual o link do console".
---

# Subir o agent-console

Uma coisa antes de tudo: **um console no ar tem sessões vivas dentro dele.** Um
agente em memória, um turno no meio do caminho, uma pergunta de permissão
esperando resposta — nada disso está em disco. Então esta skill nunca reinicia o
que está rodando. Se está no ar, o trabalho é imprimir o link e parar.

Toda a parte mecânica está em um script — **o que está ao lado desta SKILL.md**,
em `scripts/console.sh` a partir do diretório desta skill. Isso importa porque
existem duas cópias dele: a do kit, que vale antes de qualquer instalação, e a de
`~/.claude/skills/agent-console`, que vale depois. Rodar a que está ao lado é o
que faz a mesma instrução funcionar nos dois momentos.

Rode-o e leia o retrato:

```bash
bash scripts/console.sh status      # a partir do diretório desta skill
```

Ele responde em linhas `chave=valor`. As que dizem onde você está:

- `kit` — a pasta distribuível (a que tem `install.sh`). É ela que permite
  instalar sem passo no terminal.
- `instalado` — se o `install.sh` já rodou nesta máquina, ou seja, se as skills e
  ferramentas estão em `~/.claude` e valem fora do kit.
- `dir` — a árvore do console que ele vai subir.
- `bun` e `python3` — o que compila e o que desenha o ícone.
- `executavel` — se já existe binário gerado.

E as de sempre: `node`, `deps`, `credencial`, `agentes`, `servidor`, `web`,
`link`, mais os três opcionais (`backup`, `retencao`, `webhook`).

## O caminho

**1. Já está no ar?** (`servidor=no ar` e `web=no ar`) → dê o link e pare.
Mencione em uma linha só o que estiver faltando dos opcionais, sem oferecer
consertar — a pessoa pediu para abrir o console.

Um aviso que evita um diagnóstico errado: `servidor=no ar` com `web=fora` é o que
o **executável** parece. Ele serve a interface de dentro de si e usa uma porta só.
Confira `executavel=` no retrato antes de chamar isso de metade quebrada — está
descrito adiante, em *O executável*.

**2. Máquina nova** (`instalado=não` e `kit=` com um caminho) → **instale, não
explique como instalar.** É este o caso de quem acabou de receber o kit: abriu o
Claude Code dentro da pasta e pediu o console. Não há passo no terminal antes
disto, e não deve haver.

```bash
bash scripts/console.sh setup
```

O que ele faz, pelo `install.sh` do kit: copia as skills e as ferramentas para
`~/.claude` sem sobrescrever nada seu, cria a pasta do conhecimento, instala as
dependências, **compila o executável e cria o atalho com ícone**. Termina dizendo
onde o executável ficou.

**Se ele responder `falta=bun` ou `falta=python3`**, ele para antes de começar e
imprime como instalar cada um. Pergunte à pessoa e instale você — é uma mudança
na máquina dela, e é por isso que o bash não faz sozinho. Depois rode o `setup` de
novo.

**Se `instalado=sim` mas você quer o que o kit tem de novo:** o `install.sh` nunca
sobrescreve, então uma skill sua com o mesmo nome fica como está — inclusive uma
versão velha desta. Para trocar, é `--force`, e ele exige permissão explícita
quando não há terminal: pergunte primeiro, e só então
`AGENT_CONSOLE_FORCE_OK=1 bash scripts/console.sh setup --force`.

**3. Não achou nada** (`dir=NÃO ACHEI` e `kit=NÃO ACHEI`) → o console não está
nesta máquina e você não está dentro do kit. Pergunte onde está, ou aponte o
caminho: clonar o kit e abrir o Claude Code dentro dele. Não saia procurando com
`find` por conta própria; o script já procurou.

**4. Falta dependência** (`deps=faltam`) → `console.sh up` instala sozinho antes
de subir. Não rode `npm install` na mão.

**5. Sobe:**

```bash
bash scripts/console.sh up
```

Ele instala se precisar, sobe destacado (sobrevive ao fim desta conversa),
espera as duas metades responderem e imprime o link. Se falhar, ele já mostra o
fim do log — leia o erro e diga o que é, em vez de tentar de novo.

**Numa instalação que acabou de acontecer, o `up` não é o fim.** O `setup` já
deixou um executável e um atalho — entregue o ícone, que é o que dispensa terminal
para sempre, e deixe o `up` para quando a pessoa pedir o link ou estiver mexendo no
código do console.

**6. Só então, os personagens.** O link é o que foi pedido; entregue primeiro.

## O executável, quando fizer sentido oferecer

O console de desenvolvimento são dois processos e duas portas, e vive enquanto o
terminal viver. Existe um segundo jeito de rodar: um executável de um arquivo só,
que serve a interface de dentro de si, abre a própria janela e não precisa de
terminal nenhum. É a mesma base de dados e os mesmos agentes — muda só a forma de
ligar.

Ele **não é distribuído pronto, é gerado aqui**. Compilar na máquina de destino é
o que faz o `.exe` do Windows sair com ícone e sem terminal preto, e o que evita
que SmartScreen e Gatekeeper bloqueiem um arquivo baixado da internet.

```bash
bash ~/.claude/skills/agent-console/scripts/console.sh build
```

Sai em `dist/`, e sob WSL o script também cria o atalho na área de trabalho.

**Quando oferecer:** quando a pessoa disser que quer abrir o console sem
terminal, quando reclamar de ter de subir toda vez, ou quando pedir um ícone.
Não ofereça junto com o link — quem pediu para abrir o console quer o link, e uma
oferta no meio disso é ruído.

**Se o `bun` faltar**, o script diz e para, com o comando de instalação da
plataforma. Ele não instala por conta própria: é uma mudança na máquina da
pessoa, e quem pergunta é você, não o bash.

**Uma coisa que muda depois disso:** rodando pelo executável, o console é *uma*
porta, não duas. O `status` deste script espera as duas metades e vai dizer que
só metade está no ar. Não é defeito e não tente consertar — só reporte que ele
está rodando como executável.

## Os personagens

**O console não vem com time, e isso é de propósito.** Um agente com personagem
só funciona quando a voz é de alguém que *você* reconhece, e um time herdado da
máquina de outra pessoa vira nome estranho num seletor. Então quem instala
escolhe — inclusive o gestor de tarefas, que antes vinha pronto e chamado Gus.

Leia do retrato: `agentes=N` e o gestor. Para saber se existe gestor:

```bash
grep -l "^role: manager" ~/.claude/agents/*.md 2>/dev/null
```

Três situações, e o que fazer em cada:

- **Sem agente nenhum** (`agentes=0`) → o seletor abre vazio. Diga isso e
  pergunte na mesma mensagem em que dá o link.
- **Tem devs, não tem gestor** → o quadro de tarefas funciona, mas a nota diária
  de tarefa parada não tem em qual conversa cair. Ofereça criar o gestor.
- **Tem gestor** → não pergunte nada. Está pronto.

Quando for perguntar, use `AskUserQuestion` e faça **duas** perguntas de uma vez:

1. **O que criar agora** — opções: um gestor de tarefas; um gestor e alguns devs;
   só devs; nada agora. Recomende gestor + devs quando não há nada.
2. **Quais personagens** — é aqui que a resposta é dela, não sua. Ofereça três ou
   quatro exemplos concretos para dar a ideia da liberdade que existe (um
   personagem conhecido — *Ellen Ripley*, *Tony Stark*, *Gandalf*; ou uma
   descrição — *"uma mentora paciente que odeia atalho"*), e deixe claro que a
   opção livre é a normal. **Nunca escolha os personagens por ela.**

Se ela disser "não agora", pare aí. Não insista, não pergunte de novo na próxima
vez, e não crie um genérico "para ela ter algo" — um personagem que ninguém
escolheu é pior que um seletor vazio, porque parece decidido.

Com as respostas, crie cada agente pela skill `criar-agente`, um por vez:

- **o gestor** sai de `~/.claude/skills/criar-agente/templates/gestor-base.md` —
  o ofício inteiro vem copiado, você escreve só a seção *Sua voz*. O frontmatter
  tem `role: manager`, e é por essa linha que o console o encontra: mantenha.
- **os devs** saem de `agente-base.md`, na mesma pasta.

**Um gestor só.** Se já existe um e a pessoa quer outro, diga quem é o atual e
pergunte se é para substituir — dois `role: manager` é erro de configuração, e o
console escolhe entre eles por ordem de nome, que não é uma escolha.

Agentes são lidos do disco a cada pedido, então um personagem criado agora
aparece no seletor **sem reiniciar** o console. Diga isso — a pessoa vai supor o
contrário.

## Fechando

Termine com o link e uma linha por coisa que ficou de fora, quando ficou:

- `backup=não configurado` → `scripts/backup.sh` e a pergunta que o `install.sh`
  faz. Vale insistir uma vez: é o que separa ter cópia de ter intenção.
- `retencao=não agendada` → a janela móvel de 30 dias das conversas
  (`scripts/prune.sh`). Opcional de verdade.
- `webhook=não configurado` → sem ele, a nota de tarefa parada só aparece na
  conversa do gestor, e não te alcança com o console fechado.

Não conserte esses três por iniciativa própria. Todos mexem em cron, em pasta de
nuvem ou em credencial de terceiro, e nenhum deles é "subir o console".

## Os outros comandos do script

```bash
console.sh status     # o retrato, sem tocar em nada
console.sh setup      # a instalação inteira do kit (skills, deps, executável, ícone)
console.sh install    # só as dependências desta árvore
console.sh up         # só subir, em modo dev
console.sh build      # gerar o executável (e o atalho, sob WSL)
console.sh logs 60    # o fim do log de quem está rodando
```

Duas portas se precisar subir uma segunda instância ao lado da que está no ar,
sem derrubar as sessões dela:

```bash
CONSOLE_PORT=4318 WEB_PORT=5318 bash ~/.claude/skills/agent-console/scripts/console.sh up
```
