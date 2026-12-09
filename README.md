# Agent Console Kit

Um time de agentes com personagem, um quadro de tarefas compartilhado por todos
eles, uma base de conhecimento que atravessa projetos, e uma página local para
conversar com tudo isso.

É a experiência inteira empacotada: instala, sobe, funciona.

Abra o Claude Code **dentro desta pasta** e peça o console:

```
/agent-console        # instala tudo, compila, cria o ícone e pergunta quais personagens você quer
```

Um passo, e nenhum no terminal. A skill mora em `.claude/skills/`, aqui dentro,
então ela existe no primeiro segundo — antes de qualquer instalação. Ela lê o
estado da máquina, roda a instalação inteira se for a primeira vez, e termina
entregando o atalho com ícone. Depois disso, `/agent-console` vale de qualquer
pasta, porque as skills passaram a viver também no seu `~/.claude`.

Quem preferir o terminal continua podendo — é o mesmo caminho, sem o Claude no
meio:

```bash
bash install.sh            # skills, ferramentas, dependências, executável e ícone
bash install.sh --dry-run  # o que ele faria, sem escrever nada
```

(`bash install.sh` e não `./install.sh`: arquivo que passou por Windows ou por zip
chega sem o bit de execução, e `./` responde "Permission denied" sem dizer por quê.)

## Para distribuir

O kit vive em [MicaellyUchoa/agent-console](https://github.com/MicaellyUchoa/agent-console) (privado),
e quem quiser usar clona:

```bash
gh repo clone MicaellyUchoa/agent-console   # ou: git clone https://github.com/MicaellyUchoa/agent-console.git
```

O clone traz o fonte e nada mais: `node_modules`, `console/dist`, o
`web-bundle.ts` gerado e os ícones compilados estão no `.gitignore` e se reproduzem
na instalação. E traz a `.claude/` inteira — a pasta oculta que um pacote montado
arrastando arquivos no Explorer do Windows perdia, e com ela a skill, que é a única
peça que torna a instalação automática.

E onde cada coisa vai parar depois que a pessoa roda `/agent-console`:

| o que | onde |
|---|---|
| skills e ferramentas | `~/.claude/skills/`, `~/.claude/tools/` |
| guia do conhecimento | `~/.claude/knowledge/` |
| dependências | `<kit>/console/node_modules/` |
| executável e ícone | `<kit>/console/dist/` |
| atalho | área de trabalho e menu Iniciar (WSL/Windows), `~/.local/share/applications` (Linux), `~/Applications` (macOS) |
| conversas, quadro e logs | `~/.agent-console/` |
| backup e retenção | duas linhas no `crontab` |

Nada é sobrescrito: skill, agente ou ferramenta sua com o mesmo nome fica como
está, e o instalador avisa o que pulou.

Precisa de três coisas: **Bun**, que é o que executa o console (o instalador
oferece instalar, e ele não pede sudo); **Node 20 ou mais novo**, que já não roda
o servidor mas continua sendo quem instala as dependências e compila a interface;
e o **Claude Code logado** — veja abaixo.

## O SDK, e o que isso significa para quem instala

O console não fala com a API da Anthropic por conta própria: ele dirige o
[Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk), que é o mesmo
motor do Claude Code. Três consequências que valem saber antes de distribuir.

**A conta é de cada um.** Não existe chave embutida neste pacote e não há nada
para configurar: o SDK usa a credencial que o Claude Code já gravou em
`~/.claude/.credentials.json`. Cada pessoa precisa ter feito login uma vez
(`claude`, e seguir o fluxo) — ou ter `ANTHROPIC_API_KEY` no ambiente. O
`install.sh` avisa se não achar nenhum dos dois, porque sem isso tudo instala e
nada funciona: a sessão morre no primeiro turno.

Como consequência, **o consumo cai no plano de quem usa**, não no seu. O console
mostra o custo por conversa e a cota do plano na lateral — os dois são da conta
de quem está rodando.

**A versão está cravada.** O SDK é `0.3.x`: pré-1.0, com release quase diário e
sem promessa de compatibilidade entre versões. O `package.json` fixa
`0.3.226` — a versão em que tudo isto foi testado — em vez de aceitar a mais
nova. Para atualizar, mude o número e rode `npm install`; se algo quebrar, o
número antigo continua funcionando.

**A instalação usa `npm install`, nunca `npm ci`.** O SDK traz o executável do
Claude Code como `optionalDependency` por plataforma (são oito: linux, darwin e
win32, x64 e arm64). O `package-lock.json` que vai no pacote foi gerado em
Linux x64 e **não tem a entrada do Mac** — `npm ci` recusaria o lock, enquanto
`npm install` acrescenta a da máquina atual. Com a versão cravada no
`package.json`, isso não abre porta para vir um SDK diferente.

**E `node_modules` não viaja no pacote.** São 770 MB e 10.896 arquivos contra
2 MB e 178 de fonte — 99,7% do peso, e todo ele regenerável. O que garante que
você recebe as mesmas versões é o `package-lock.json`, não a pasta: a partir do
fonte, `npm install` traz os 284 pacotes em cerca de 12 segundos, com o SDK
exatamente em `0.3.226`. `dist/` também fica fora, por um motivo
diferente — são ~90 MB por plataforma, e um build versionado envelhece em silêncio
em relação ao código que deveria refletir. Ele se reproduz com um comando, e é o
próprio `install.sh` que o roda no fim, na máquina de destino: compilar no destino
é o que faz o `.exe` sair com ícone e sem terminal preto, e o que evita que
SmartScreen e Gatekeeper barrem um arquivo baixado da internet.

A consequência de aceitar: **a instalação precisa de rede.** Sem acesso ao
registry do npm, `install.sh` falha na etapa do console (e diz isso). Se você
precisa instalar offline, rode `npm install` numa máquina com rede e leve a pasta
`console/` inteira — aí o `node_modules` vai junto por escolha, e não por
descuido.

## O que a instalação faz com o que você já tem

**Nada é sobrescrito.** Se você já tem uma skill, um agente ou uma ferramenta
com o mesmo nome, o seu fica e o do kit é pulado, com aviso na tela. Rode
`./install.sh --dry-run` para ver exatamente o que entraria antes de decidir.

Quem instala isto já tem um `~/.claude` com trabalho dentro, e um instalador que
apaga configuração alheia é um instalador que ninguém roda duas vezes.

## O que vem junto

### O console

Uma página local onde cada conversa roda com um agente seu. Conversa em bolhas;
o que o agente fez por trás — pensamento, chamadas de ferramenta, resultados —
fica numa gaveta que abre clicando na bolha, sem empurrar a conversa.

As conversas ficam em `~/.agent-console/`, e abrir uma carrega **o fim dela**,
não o arquivo inteiro. O que veio antes está atrás de um clique.

Para subir, dentro do Claude Code:

```
/agent-console
```

A skill acha a instalação, instala o que faltar, sobe destacado (sobrevive ao fim
da conversa) e devolve o link. Se já estiver no ar, ela só mostra o endereço —
**nunca reinicia**, porque um console no ar tem sessões vivas em memória: um turno
no meio do caminho e uma pergunta de permissão esperando resposta, nada disso em
disco.

Detalhes de arquitetura, permissões e API: [`console/README.md`](console/README.md).

**Ou como um programa.** O mesmo console também roda como um executável único —
um arquivo que se clica, que serve a interface de dentro de si e abre a própria
janela, sem terminal e sem segunda porta. Ele não vem pronto no kit: é gerado na
sua máquina, com

```
console.sh build
```

e a razão de ser gerado, e não distribuído, é prática. Compilando no destino, o
`.exe` do Windows sai com ícone e sem terminal preto — o Bun só embute essas
coisas quando está rodando no próprio Windows — e um arquivo que nunca atravessou
a internet não é barrado pelo SmartScreen nem pelo Gatekeeper. É o mesmo banco,
os mesmos agentes e as mesmas conversas; muda a forma de ligar.

### O quadro de tarefas

Uma barra no topo da lateral com a sua lista, na ordem de prioridade. É o único
estado do console que não pertence a nenhuma conversa: **qualquer agente, em
qualquer conversa, enxerga e atualiza o mesmo quadro**.

A regra que dá sentido a ele: **só você conclui tarefa**. Um agente que termina
o trabalho chama `report_task`, e a tarefa para de vez em "aguardando" — o
pedido aparece numa faixa acima do composer, na conversa que você está lendo,
com a cara de quem reportou e duas respostas: **Concluída** ou **Ainda não**.
Nenhum modo de permissão dispensa esse ok, nem `bypassPermissions`.

Cada tarefa tem cronômetro, e quem pega mostra a cara na linha.

**A lista é da semana.** Numa semana nova, o que ficou concluído sai de vista e o
que não foi feito atravessa — movido, não recriado, então id, cronômetro e "parada
há N dias" continuam os mesmos. Nada é apagado: a semana anterior fica no
histórico com os tempos, que é de onde sai "tarefa desse tipo tem levado umas 2h
aqui". A virada acontece na primeira leitura da semana, sem relógio nenhum para
desalinhar.

**E o que parou de andar, o console conta sozinho.** Uma tarefa esquecida é
invisível justamente porque nada acontece com ela. Uma vez por dia, as que não se
moveram há 3+ dias viram um card na conversa do gestor — separadas entre `travada
em andamento`, `começada e largada` e `esperando seu ok`, porque são devidas por
gente diferente.

**Fila não é atraso:** item de backlog nunca tocado fica de fora, porque backlog
que não anda é backlog funcionando, e cobrá-lo todo dia treina qualquer um a
ignorar o aviso. O que entra é o que o quadro comprova ter sido tomado, e a prova
é o cronômetro. Se um item da fila está sendo feito fora do quadro, quem sabe é o
rastreador — e essa passada é do gestor, que lê o card e cala sobre o que está em
`Backlog`. O relógio não zera quando você reprioriza nem quando a tarefa é
carregada para a lista do dia seguinte, que é o que faria o aviso emudecer
justamente nas mais velhas. Um webhook opcional
(`AGENT_CONSOLE_NOTIFY_WEBHOOK`) leva o mesmo aviso para o Slack, para te
alcançar com o console fechado.

Quem checa isso é o **servidor**, não um agente em loop: um `setInterval` de 15
minutos que faz uma query e desiste cedo — dezenas de microssegundos por tique,
zero token, zero chamada de modelo. O agente só entra na hora em que você abre a
conversa e lê a nota, e aí o que se espera dele é o julgamento que a lista não
tem.

E o relógio mede movimento **no quadro**, que não sabe nada do seu rastreador.
Numa lista tirada de um backlog, a maior parte dos itens carrega uma chave de
Jira no título e pode ter andado lá sem andar aqui. Por isso o gestor tem
instrução de conferir o card antes de cobrar: mexeu lá e não aqui, ele oferece
atualizar o quadro; fechou lá, oferece confirmar. A alternativa — o quadro virar
espelho do rastreador — é outra decisão, e o quadro hoje é outra coisa: o que
você se comprometeu a fazer **hoje**, com a sua prioridade.

### O gestor de tarefas

Um papel, não um personagem. Ele recebe a sua lista em prosa, ordena por
prioridade com critério, liga o cronômetro, registra o que os outros agentes
reportam e cobra o que travou. Não escreve código — isso é dos personagens que
você criar.

**E o personagem dele também é seu.** Antes o kit trazia um gestor pronto,
chamado Gus, e essa exceção não se sustentava: quem instalava ficava com um
personagem que não escolheu, no papel mais falado do console. Agora vem o ofício
(`.claude/skills/criar-agente/templates/gestor-base.md`) e a pergunta — o `/agent-console`
pergunta quem você quer e a `criar-agente` escreve.

O que o console procura é a linha `role: manager` no frontmatter, e não um nome.
É por ela que a nota diária de tarefa parada acha em qual conversa cair. Exatamente
um agente deve tê-la.

### Os personagens, que você cria

**O kit não traz um time pronto de propósito.** Um agente com personagem só
funciona quando a voz é de alguém que *você* reconhece — e um time herdado da
máquina de outra pessoa vira só nome estranho no seletor.

Peça, no Claude Code ou no próprio console:

```
cria um agente da Ellen Ripley
quero um agente que seja um mentor paciente e que odeia atalho
faz um agente do Gandalf
```

A skill `criar-agente` monta o arquivo seguindo a mesma estrutura dos agentes
que deram origem a este kit: um bloco de **critério de engenharia idêntico para
todos** — ler o código antes de mexer, escopo é o que foi pedido, evidência em
vez de achismo, confirmar antes do irreversível, reportar o que aconteceu de
verdade — e uma seção de **voz** que é só daquele personagem.

Personalidade nunca altera critério. Um agente com voz de pirata continua
perguntando antes de apagar coisa. O que muda é o jeito de dizer, e ele não é
enfeite: um agente que informa sem julgar é indistinguível de um log.

Os esqueletos ficam com a skill, em
[`.claude/skills/criar-agente/templates/`](.claude/skills/criar-agente/templates/): `agente-base.md`
para um dev e `gestor-base.md` para o gestor de tarefas. Caso você queira
escrever um à mão.

### As skills

| Skill | Para quê |
| --- | --- |
| `agent-console` | Sobe o console e devolve o link; instala o que faltar e oferece criar os personagens |
| `criar-agente` | Cria personagens novos (acima) |
| `daily-digest` | Junta o trabalho de ontem (Jira, GitHub, calendário, git) e manda no Slack |

E cinco ferramentas em `tools/`: comparar textos, docx→html, pdf→texto, auditor de `And` sem `Then` no Kotest e o init script do Gradle para Testcontainers.

### A base de conhecimento

O console indexa o que o time já escreveu — memórias, docs de arquitetura,
runbooks, scripts — e deixa isso buscável **de qualquer diretório**, que é o que
esses arquivos não conseguem sozinhos: uma memória escrita sob um projeto é
invisível de todos os outros.

Nada é copiado para virar dono do assunto: os documentos ficam onde estão. O que
o console guarda é um índice, reconstruído a cada start — e mantido em dia durante
a conversa: uma nota escrita agora em `~/.claude/knowledge` é achada pela busca na
hora, sem restart.

O catálogo do que existe entra no system prompt de toda sessão, com teto de 4.000
caracteres e ordenado por curadoria: o que foi escrito à mão aparece inteiro, a
cauda longa (docs de repo, scripts) fica atrás da busca. Aqui isso dá ~1,4k tokens
por sessão, cacheados — não é custo por mensagem.

Conhecimento **novo** nasce em `~/.claude/knowledge/`, fora de qualquer
repositório — documento escrito dentro de um projeto está a um `git add .` de
subir numa branch onde ninguém o pediu. Fica sob `~/.claude` junto de agents,
skills e tools porque é da mesma natureza que eles: escrito à mão, e parte do
que você copia ao trocar de máquina. `~/.agent-console` é o oposto — só o que o
console gerou.

### O backup

`console/scripts/backup.sh` leva o banco (um snapshot, sobrescrito a cada dia,
via `VACUUM INTO`) e espelha conversas, uploads, avatares e
`~/.claude/knowledge` para onde você mandar. O espelho nunca apaga; o snapshot
não guarda histórico, porque o banco é projeção dos transcripts que o espelho
mantém:

**O `install.sh` pergunta onde**, listando as pastas de nuvem que achar na sua
máquina (OneDrive, Drive, Dropbox, Nextcloud), mais a opção de digitar um caminho
ou deixar para depois. Um backup que depende de alguém lembrar de configurar
depois é um backup que não existe, e essa pergunta custa dez segundos.

A escolha vai para `~/.agent-console/backup.conf` — uma linha, fácil de trocar
sem mexer no crontab. A variável `AGENT_CONSOLE_BACKUP` no ambiente ganha dela,
quando existe.

Na mesma pergunta ele oferece o agendamento **de hora em hora** com
`--if-needed`, e não uma vez por noite: um tique fixo perde o dia sempre que a
máquina está dormindo naquele minuto, e o cron nunca roda tarefa atrasada. A
guarda pergunta "hoje já tem snapshot?" e recupera na primeira hora acordada.

Rodar de novo não repergunta nem duplica cron — se já houver configuração, ela é
mantida. Sem terminal interativo (instalação por pipe, CI), ele pula em silêncio
em vez de travar esperando resposta.

```bash
console/scripts/backup.sh --dry-run   # confere sem escrever
```

### A retenção

`console/scripts/prune.sh` mantém uma **janela móvel de 30 dias**: a mensagem que
passou de 30 dias sai, em toda conversa — inclusive nas que ainda estão abertas.

O corte é por mensagem, não por conversa, e é essa a diferença que importa. Por
conversa, uma thread aberta em junho e respondida ontem nunca vence e carrega
junho para sempre. Por mensagem, ela continua aberta sem o rabo velho: o que
sobra é sempre os últimos 30 dias, mesmo no trabalho que não acaba. Quando a
conversa inteira passou do corte, ela sai completa em vez de virar casca vazia.

Saem as quatro bases de uma vez — a pasta em `sessions/`, as tabelas, o índice de
busca e as imagens que a mensagem apagada citava. Conhecimento, quadro de
tarefas, avatares e snapshots de página nunca entram. E isto apara a cópia do
console, não a memória do agente: o contexto que ele retoma vem da sessão do SDK,
em `~/.claude`, que não é tocada.

Com o servidor no ar a remoção vai pela API dele, que é o caminho que avisa a
sessão viva antes de escrever. Todo índice do console é posição no arquivo, e uma
sessão viva responde reconexão pela memória — aparar o disco por fora deixaria as
duas discordando. Servidor fora, é feito localmente.

**O `install.sh` pergunta, e o padrão é não.** É a única coisa que este
instalador faz que apaga; ligar tem que ser escolha de quem instala, não default
de quem empacotou. Com o backup configurado, o que sai daqui continua na cópia da
nuvem — o espelho nunca apaga no destino.

```bash
console/scripts/prune.sh              # dry-run: o que ela pegaria (é o padrão)
console/scripts/prune.sh --apply
```

## Limites que você deve conhecer antes de distribuir

- **Sem autenticação no console.** É para rodar em `localhost`. Quem alcançar a
  porta roda ferramentas na máquina de quem instalou.
- **`~/.claude/.credentials.json` nunca deve ser versionado nem copiado.** Ele
  é o login da pessoa. O instalador não toca nele e o backup não o espelha — mas
  se alguém resolver colocar o próprio `~/.claude` num git, precisa ignorá-lo
  explicitamente.
- **Testado em Linux/WSL.** As outras plataformas o SDK suporta, mas ninguém
  rodou este kit nelas ainda. O primeiro colega de Mac é o teste.
