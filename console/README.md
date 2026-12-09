# Agent Console

Uma página local para conversar com sessões do Claude, cada uma rodando com um
dos agentes definidos em `~/.claude/agents/` (kratos, mario, snake, trevor, cj…).

- **Backend**: Node + TypeScript, Express + `ws`, dirigindo o
  [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk) em modo de
  entrada por streaming — uma `query()` por sessão, viva enquanto a conversa durar.
- **Frontend**: React + Vite.

## Rodando

Dentro do Claude Code, a skill faz tudo:

```
/agent-console
```

Ela acha a instalação, instala o que faltar, sobe destacado (sobrevive ao fim da
conversa) e devolve o link. Se já estiver no ar, **só mostra o endereço** — nunca
reinicia, porque um console no ar tem sessões vivas em memória: um turno no meio
do caminho, uma pergunta de permissão esperando resposta, nada disso em disco.

À mão:

```bash
npm install     # uma vez, na raiz (workspaces)
npm run dev     # sobe backend (4317) e frontend (5317)
```

Abra <http://localhost:5317>. O Vite faz proxy de `/api` e `/ws` pro backend, então
não tem CORS nem porta pra configurar no browser. `PORT` e `WEB_PORT` mudam as
duas portas — o que permite uma segunda instância ao lado da que está no ar.

Autenticação é a mesma do Claude Code — o SDK usa as credenciais que você já tem
logadas. Se `claude` funciona no terminal, isso aqui funciona.

## Como funciona

Os servidores MCP internos (`board`, `history`, `knowledge`, `run`, `diff`,
`page`) são construídos **por sessão**, dentro do `buildOptions` — nunca uma
instância de módulo compartilhada. Uma instância se liga à primeira sessão que a
pega, e toda sessão seguinte recebia o servidor listado como conectado servindo
**zero ferramentas**: sem erro, sem aviso, só um agente que silenciosamente não
alcançava o quadro nem o arquivo. A primeira conversa de cada processo
funcionava e as outras não.

Cada sessão vira uma chamada `query()` alimentada por uma fila assíncrona
(`AsyncQueue`). Isso é o que permite mandar mensagens novas no meio da conversa,
interromper, e manter contexto entre turnos sem passar `resume` toda hora.

O agente escolhido entra como **persona** por cima do preset do Claude Code:

```ts
systemPrompt: { type: "preset", preset: "claude_code", append: agent.prompt }
```

Ou seja, o agente mantém todo o know-how de uso de ferramentas do Claude Code e
ganha a voz/critério do arquivo `.md`. O `model:` do frontmatter é respeitado
(`inherit` deixa o SDK escolher).

`settingSources: ["user", "project", "local"]` faz o CLAUDE.md, os hooks e as
regras de permissão que você já usa no CLI valerem aqui também.

### Permissões

`canUseTool` transforma cada pedido de ferramenta num evento no WebSocket e a
página mostra Allow/Deny. Vale notar: o `canUseTool` só dispara quando o fluxo
chega até o prompt — se um hook (como o `rtk hook claude` do seu settings.json)
ou uma regra de allowlist já aprovou, a ferramenta roda direto, sem perguntar.
Sem resposta em 5 minutos, o pedido é negado por timeout.

Os modos disponíveis são `default`, `plan`, `dontAsk` e `bypassPermissions` —
dá pra trocar no meio da sessão pelo seletor no topo.

### Pergunta não é permissão

Duas chamadas não perguntam "posso?", e sim "o que você quer?" e "isso está
pronto?": `AskUserQuestion` e `confirm_task` do quadro. Nenhum modo responde
essas por você — aprovar automaticamente não as concede, faz elas rodarem
**sem resposta dentro**. Era o que acontecia: em `bypassPermissions` a pergunta
do agente nunca aparecia na tela, voltava para ele como *"the user did not
answer the questions"* e ele seguia como se tivesse perguntado e sido ignorado.
Aconteceu 7 vezes aqui antes de alguém notar; nas sessões em `default`, 100%
das perguntas foram respondidas.

A causa é que o SDK só entrega a pergunta pelo `canUseTool`, e
`bypassPermissions` pula esse caminho inteiro. Então o console **não passa esse
modo para o SDK**: ele pede `default` e concede tudo sozinho no `canUseTool`
(`sdkMode()`). Mesmo efeito para todo "posso?", e o gancho por onde as
perguntas viajam continua existindo. As duas chamadas do `ALWAYS_ASK` ficam de
fora dessa concessão — o modo continua pulando permissões, só não pula mais
você.

## A tela

Conversa em bolhas, como no WhatsApp. Enquanto o agente trabalha, a bolha dele
mostra o texto que já saiu mais **"escrevendo…"**; clicar nela abre o **drawer**
à direita com o que está por trás — thinking, cada chamada de ferramenta e cada
resultado.

A resposta do agente é renderizada como **markdown** (GFM: tabelas, listas,
blocos de código, links). HTML cru não é interpretado de propósito — esse texto
carrega o que as ferramentas leram do disco, e a página tem um socket que aprova
permissão; markdown puro tira essa pergunta da mesa.

Pedido de permissão também mora no drawer, fixado no topo com Allow/Deny. Quando
há um pendente, a bolha viva **pisca laranja**.

O que você digitou e não mandou **fica com a conversa**, não com a caixa. O
composer não guarda texto próprio: o rascunho (texto e anexos) mora por id de
conversa, então começar uma mensagem pro gus, ir ver o que o kratos respondeu e
voltar traz o texto de volta onde estava — em vez de ele te seguir e correr o
risco de ser mandado pro agente errado. Rascunho vive na memória da aba: mandar
a mensagem ou apagar a conversa o descarta, e recarregar a página também.

Imagens: dá pra colar, arrastar ou anexar pelo 📎 no composer (até 8 por
mensagem; acima de 1600px ou 1,5 MB o browser reduz antes de mandar). A foto de
perfil de cada agente se troca clicando no avatar do cabeçalho — ela é por
agente, então vale pra todas as conversas com ele.

### Quanto da janela já foi

O cabeçalho da conversa mostra uma barra fina com o quanto do contexto está
ocupado, e o traço vermelho marca onde o Claude resumiria sozinho (967k de 1M —
96,7%). Passe o mouse e sai a lista do que ocupa: prompt de sistema,
ferramentas, skills, memórias e as mensagens.

Ela não é luz de emergência. Nenhuma conversa aqui jamais chegou perto do
gatilho — em 113 sessões, zero compactações. O que a barra serve para é o outro
custo de um contexto gordo: **cada turno reenvia tudo**, então uma barra subindo
é uma barra dizendo que a próxima resposta vai custar e demorar mais que a
anterior. Esse é o momento de abrir uma conversa nova, e ele chega muito antes
de qualquer limite.

Uma conversa começa em torno de 30k antes de você dizer qualquer coisa —
ferramentas de sistema, o preset, a persona, o catálogo de conhecimento e as
skills. O número só existe enquanto há um agente vivo: sem sessão, o SDK não tem
a quem perguntar, a rota devolve `null` e a barra não aparece.

## Quadro de tarefas

A barra no topo da sidebar é a sua lista, na ordem de prioridade. Ela fica fora
de qualquer conversa de propósito: "quanto falta" é a pergunta que você faz
olhando para outra coisa.

A barra inteira é um botão, e mostra só o que se lê de relance: quanto falta, o
que está rodando (com a cara de quem pegou) e o que aguarda seu ok. A **lista**
abre num drawer, no mesmo plano do de atividade — antes ela se desdobrava dentro
da sidebar, o que empurrava as conversas para baixo e não deixava espaço para os
botões que cada linha precisa. Os dois drawers dividem um lugar só à direita:
abrir um guarda o outro, porque duas gavetas empilhadas seriam uma escolha que
ninguém tem motivo para fazer.

O quadro é o único estado deste console que não é projeção de conversa — mora só
no banco (`boards`, `board_tasks`). O `run` já mostra progresso, mas dentro de
uma resposta; reabra amanhã e o procedimento acabou. Um quadro atravessa
agentes, conversas e restart.

**Só você conclui tarefa.** Um agente que terminou o trabalho chama
`report_task`, e a tarefa para de vez em `reported` — esperando você.

E o pedido vai **para onde você está olhando**: uma faixa acima do composer, na
própria conversa, com a cara de quem reportou, o que ele diz ter terminado e as
duas respostas — **Concluída** ou **Ainda não** (que devolve a tarefa para a
lista). A barra na lateral fica laranja em paralelo. Antes isso era só uma linha
cinza numa barra fechada num canto: estava lá e passou batido por cinco minutos,
o que para uma decisão que bloqueia alguém é o mesmo que não estar lá. Atenção
está no fio, então o pedido vai ao fio. O caminho para
`done` é o ✓ na barra ou o `confirm_task` — que **não** é auto-aprovado no
`canUseTool`, ao contrário do resto do servidor: o console pergunta antes de
fechar tarefa, então "quem dá o ok sou eu" é garantido pelo harness, não
prometido num arquivo de prompt. Nem `bypassPermissions` o dispensa (ver
[Pergunta não é permissão](#pergunta-não-é-permissão)) — senão a garantia
valeria só nos modos que você quase não usa.

**Quem está com a tarefa aparece na barra.** Um agente que pega algo da lista
chama `start_task` com o próprio nome em `by`, e a cara dele fica na linha
enquanto trabalha — de relance você sabe de quem é aquilo, sem perguntar. É
diferente de `reported_by`, que só chega quando o trabalho acabou: o momento em
que interessa saber de quem é a tarefa é enquanto ela está sendo feita.

Tarefa sem `by` é sua, e a coluna fica vazia — nenhuma cara é inventada.
Reportar preenche o vazio, mas nunca sobrescreve: uma tarefa que o cj pegou e o
kratos entregou mostra os dois, porque esse repasse é justamente o que você
ia querer ver.

O cronômetro conta de `start_task` até a sua confirmação, e **uma tarefa fica
ativa por vez** — começar outra pausa a anterior guardando o tempo que ela já
tinha. Por isso `seconds` é acumulado, e não a subtração de duas datas: tarefa
retomada tem duas corridas e um total. Tarefa concluída sem nunca ter começado
não tem duração, e a barra mostra `—` em vez de inventar um número.

**Nada some.** Não existe um `DELETE` em `boards` nem em `board_tasks`, e nada
expira: escrever uma lista nova **fecha** a anterior (`closed_at`), nunca a
apaga. Uma lista aberta continua aberta até alguém escrever a próxima — não há
virada de dia automática, então "Hoje — 13/08" segue na barra amanhã se ninguém
pedir uma nova.

### A lista é da semana

O que fica visível é a semana corrente. Na primeira leitura numa semana nova, o
console fecha a lista da anterior e leva adiante **o que não foi feito**; o que
ficou concluído sai de vista e fica no quadro fechado, com os tempos. **Nada é
apagado do banco** — "sumiu da lista" e "foi apagado" são coisas diferentes, e
aqui só a primeira acontece.

As pendências são **movidas**, não copiadas. Uma cópia daria linhas novas — id
diferente, cronômetro zerado, idade zerada — e o `#12` que um agente acabou de ler
viraria outro item na segunda. Movendo, a tarefa é a mesma: mesmo `id`, mesmo
`seconds`, mesmo `created_at`, mesmo `moved_at`. É por isso que "parada há 6 dias"
sobrevive à virada, que é exatamente o furo que o `moved_at` existe para tapar.

Duas decisões que evitam lixo no histórico:

- **Semana em que nada foi concluído** não fecha quadro nenhum: a mesma lista é
  renomeada para a semana nova. Fechar e abrir outra deixaria no histórico uma
  casca com zero tarefas — ruído se apresentando como registro.
- **A semana é uma coluna** (`boards.week`), não uma dedução de `created_at`. As
  duas respondem coisas diferentes: quando o quadro nasceu não muda, de qual
  semana ele é muda na virada. Deduzir forçaria reescrever a data de criação para
  a virada não repetir — ou seja, mentir sobre um fato.

A virada é **preguiçosa**: roda na primeira leitura da semana nova, não num
tique. Não há relógio para desalinhar, a máquina pode ter passado o fim de semana
desligada, e três semanas sem abrir o console viram uma virada, não três. A
semana começa na segunda, em horário local — em UTC ela viraria às 21h de domingo
numa máquina em -03, com a lista trocando enquanto ainda se trabalha.

```bash
AGENT_CONSOLE_HOME=/tmp/prova npx tsx src/scripts/probe-week.ts
```

As listas fechadas ficam atrás de **"listas anteriores"**, no fim do painel
expandido: cada uma com a data em que fechou, quantas foram concluídas, o tempo
somado e as tarefas com sua duração e autoria. Carrega só quando você abre — a
barra existe para responder "quanto falta hoje", e essa resposta nunca está ali
dentro. Uma lista fechada é registro, não área de trabalho: as linhas não têm
botão.

Os agentes alcançam o mesmo pelo `read_board` com `history: true` — é de onde
sai "tarefa desse tipo tem levado umas 2h aqui".

**O quadro viaja em cada turno.** A visão que um agente tem da lista é um
retrato de quando ele leu, e a lista se move por baixo — o gus acrescenta, você
reprioriza. Uma tarefa criada depois da última olhada de um agente simplesmente
não existe para ele, e foi assim que um trabalho terminou com o quadro ainda
mostrando ⏳, sem culpa de ninguém. Então o estado atual (só o que está em
aberto, ~50 tokens) entra como preâmbulo de cada prompt, junto ao modelo e nunca
ao transcript. Com isso um agente pega a tarefa e reporta sozinho, sem você
precisar dizer que a lista existe.

O agente **gus** (`~/.claude/agents/gus.md`) é o especialista: recebe a lista em
prosa, ordena, liga o cronômetro e mantém o quadro coerente. Mas as ferramentas
não são dele — `report_task` está em todas as sessões (`alwaysLoad`), porque
todo agente precisa saber que ela existe no momento em que termina algo, que é
exatamente o momento em que ninguém vai procurar ferramenta.

### Tarefa que parou de andar

Uma tarefa esquecida é invisível justamente porque nada acontece com ela: a lista
de hoje é igual à de ontem, e a linha que não se move é a que não chama atenção.
Então o console conta.

**O relógio é `moved_at`**, e não `created_at`. Ele é estampado em toda mutação
que é movimento de verdade — criar, iniciar, reportar, confirmar, reabrir,
descartar — e **reordenar não conta de propósito**: arrastar uma tarefa para
baixo não é progresso, e se contasse, uma tarefa poderia se esconder do check
para sempre sendo repriorizada. Ele também **atravessa a virada de quadro**:
`write_board` insere linhas novas, então `created_at` chamaria de nova uma tarefa
de quatro dias — o que zeraria o aviso exatamente nas mais velhas. Tarefa
carregada para a lista seguinte herda a idade que já tinha, casada por título
(que é a única chave que existe, e a mesma que uma pessoa usa ao copiar a linha).

**Fila não é atraso.** Item de backlog não se move por semanas e isso é o
funcionamento normal de um backlog; cobrá-lo todo dia é o jeito mais rápido de
treinar alguém a ignorar o aviso. Então só entra o que o quadro **comprova** ter
sido tomado, e a prova é o cronômetro — não o status:

| Tipo | Quem deve | Como é detectado |
| --- | --- | --- |
| `travada em andamento` | o agente | `active` — cronômetro correndo |
| `começada e largada` | o agente | `todo` **com** `seconds > 0` |
| `esperando seu ok` | você | `reported` sem confirmação |
| — (fora) | ninguém | `todo` com zero segundo: é fila |

O segundo tipo é o que quase se perdeu. `start_task` numa tarefa **pausa a
anterior e a devolve para `todo`**, guardando os segundos (`pauseActive`); como só
uma fica ativa por vez, filtrar por `status = 'active'` pegaria no máximo uma
tarefa — e deixaria de fora exatamente o caso que motiva o aviso: alguém trabalhou
duas tardes numa coisa, pegou outra, e a primeira nunca voltou. O tempo banked é a
prova de que foi tomada; o status não é. (Pausar de propósito não estampa
`moved_at`: se estampasse, começar qualquer outra tarefa zeraria o relógio da
abandonada, e nada seria detectável.)

**E a camada que o servidor não alcança.** Um item de fila pode estar sendo feito
fora do quadro, e quem sabe disso é o rastreador. Ler o Jira exige MCP, que o
`notices.ts` (Node puro) não tem — então esse filtro mora no gestor, que lê o card
das que têm chave e decide pelo status de lá: `In Progress`/`Doing` levanta,
`Backlog`/`Ready for Development` cala, fechado vira oferta de `confirm_task`. Um
filtro que depende de informação que o filtro não alcança é um filtro que mente.

Isso aparece em dois lugares, e os dois custam zero token: marcado no
`boardNote` que já viaja em cada turno (`PARADA há 4 dia(s)`), e uma vez por dia
como **nota na conversa do gestor** — um card na thread, atribuído a ninguém,
porque o agente não disse aquilo. É a mesma forma do divisor de conversa
retomada: `{type:"system", subtype:"stalled"}` no transcript, com as tarefas como
dado e não como frase, para um leitor futuro (busca, digest) receber os números.

**Por que o servidor e não cron.** O primeiro desenho era um cron, e estava
errado três vezes. Só o servidor sabe se a conversa está viva — e escrever numa
conversa viva de outro processo dessincroniza o buffer de replay dela do disco.
Só ele pode empurrar a nota para um socket aberto, então ela chega agora e não no
seu próximo refresh. E ele já fica no ar o dia todo, que era a única coisa que o
cron trazia. O tique é reproduzido em 15 linhas: na subida e a cada 15 minutos, e
a checagem é uma consulta. A checagem na subida é a que importa num laptop —
máquina dormindo às nove não roda cron às nove tampouco, e o console subindo às
seis da tarde é exatamente quando você quer o aviso do dia, não nunca.

O selo do dia mora em `~/.agent-console/notices.json`, e não no transcript onde a
nota caiu: "já foi hoje?" precisa ter resposta quando ainda não existe conversa
para escrever, e não pode depender de aquela conversa continuar existindo.

**Fora da conversa**, um webhook opcional leva o mesmo aviso para onde te alcança
com o console fechado — `AGENT_CONSOLE_NOTIFY_WEBHOOK`, no ambiente ou em
`~/.agent-console/notify.conf`. Slack aqui é webhook e não o MCP que a skill de
digest usa: aquele é autenticado interativamente dentro do Claude Code, então
nada rodando sozinho pode emprestá-lo.

**Quem é o gestor é um papel, não um nome.** A nota procura o agente cuja
frontmatter tem `role: manager` — foi o que substituiu um `"gus"` cravado no
código, que só funcionava para o time cujo gestor por acaso se chamava assim.
Nenhum gestor é resposta normal (instalação nova): a nota então só vai para o
webhook, e o log diz que não havia canal.

Os quatro parâmetros, todos com padrão razoável: `AGENT_CONSOLE_MANAGER` (força
um nome; o padrão é procurar pelo papel),
`AGENT_CONSOLE_STALL_DAYS` (`3`), `AGENT_CONSOLE_NOTICE_HOUR` (`9` — um aviso às
4 da manhã é um aviso que você passa batido) e o webhook.

```bash
AGENT_CONSOLE_HOME=/tmp/prova AGENT_CONSOLE_NOTICE_HOUR=0 \
  npx tsx src/scripts/probe-notices.ts
```

## O arquivo das conversas, como os agentes leem

Um agente alcança conversas passadas por quatro ferramentas — `list_conversations`
(id, agente, **data**, tamanho), `search_history` (busca no que foi dito),
`read_conversation` e `read_actions`. Nada disso entra em contexto por
precaução: um agente que reinicia começa barato e vai olhar quando você diz "a
gente falou de X".

O que o `read_conversation` devolve é um **digest**, e digest não é resumo. São
três `SELECT` sobre `blocks`, sem modelo no meio: o que foi **dito** (todos os
blocos `text`, verbatim, com quem falou), o que foi **feito** (os `tool_use`
reduzidos a nome + alvo) e o que ficou **de fora** (contagem e KB dos
`tool_result` e `thinking`). Determinístico, custo zero de modelo, e honesto: o
rodapé declara o tamanho da lacuna em vez de deixar você descobrir depois.

Duas escolhas fazem esse teto funcionar. **As ações viram um histograma** — as
700 ações da maior conversa aqui custam 76 KB como lista e 1 KB como
`Bash ×317 · execute_query ×82 · Read ×71 · +27 tipos`, que é a pergunta que
alguém realmente faz sobre o esforço de outro. A lista ordenada continua a uma
chamada de distância, em `read_actions`, para quando reconstruir o caminho é o
ponto. E **o corte é cabeça + cauda**: os primeiros turnos carregam o
enquadramento (o que foi pedido e por quê), então cortar o meio e declarar
quanto é melhor que cortar o começo — que era o comportamento antigo, e fazia
"leia a conversa de ontem sobre X" voltar como os últimos dez minutos de uma
discussão cujo assunto já tinha saído de cena.

Com as duas juntas, o texto inteiro da conversa de 6490 mensagens passa a caber
no teto de 200k: antes perdia 81 turnos mesmo lá.

Comparado ao **compact** do SDK, que dispara em 967k de janela e resume o
contexto vivo: o compact resolve "não caibo na janela" e mantém o agente
trabalhando; o digest resolve "o que a gente falou naquele dia" e atravessa
conversas — um agente lê o digest de uma conversa em que nunca esteve. Não são
concorrentes, e é por isso que acordar uma conversa aqui custa ~60 tokens de
aviso em vez de despejar histórico.

## Conhecimento escrito

Os agentes consultam uma base indexada de memórias, docs de arquitetura,
runbooks e scripts. **Nada disso é copiado para virar dono do assunto**: os
documentos ficam onde estão e continuam sendo a fonte da verdade. O índice
(tabelas `knowledge` e `knowledge_fts`, no mesmo SQLite) só resolve o que eles
não resolvem sozinhos — uma memória escrita sob o diretório de um projeto é
invisível de qualquer outro.

Onde ele varre, nesta ordem (`AGENT_CONSOLE_KNOWLEDGE`, separado por `:`,
sobrescreve a lista):

| Raiz | O quê |
| --- | --- |
| `~/.claude/knowledge` | **Onde conhecimento novo é escrito** |
| `~/.claude/projects` | Memórias de todos os projetos |
| `~/projects` | Docs que moram junto do código |
| `~/.claude/skills` | Runbooks já escritos como skill |
| `~/.claude/tools` | Scripts que valem reuso |

A primeira raiz é a que importa aqui. Um documento escrito dentro de um
repositório está a um `git add .` de subir numa branch onde ninguém o pediu, e
esse diretório fica fora de toda árvore de trabalho — então isso não pode
acontecer.

Ele mora sob `~/.claude`, e não sob `~/.agent-console`, pelo que as duas pastas
são: `~/.agent-console` guarda o que o console **produziu** — transcripts,
uploads, banco, snapshots de página —, nada disso escrito por alguém.
Conhecimento foi escrito à mão, como os agents, as skills e as tools ao lado dos
quais ele fica. `~/.claude` é a unidade que se copia para outra máquina, e o
conhecimento não deixa de existir porque o console foi desinstalado. O briefing que vai no system prompt de toda sessão diz aos agentes
para escrever ali, e para não criar conhecimento novo em `docs/` de repo. O que
já está nos repos continua sendo lido normalmente: são duas coisas diferentes,
e documentação que o time versionou de propósito não deveria mudar de lugar
porque o console passou a existir.

Só entra arquivo dentro de um diretório com nome de documentação (`memory`,
`knowledge`, `references`, `docs`, `.product-team`, `skills`, `tools`,
`scripts`) — `.md`, mais scripts `.py/.sh/.mjs/.js/.ts` e esses só sob `tools/`
ou `scripts/`. Teto de 400 KB por arquivo, profundidade 6, e `README.md`,
`INDEX.md`, `MEMORY.md` e `SUMMARY.md` são pulados: listas de links casam com
toda busca e não respondem nenhuma.

A reindexação completa roda a cada start do servidor, em background e sem
bloquear — um índice quebrado degrada a busca, não derruba o console. Na mão:
`npm run knowledge:index`. É sempre reconstrução do zero, então o índice reflete
o disco e nada é escrito de volta nos seus arquivos.

### O que o catálogo custa

O briefing (`knowledgeBriefing`) entra no system prompt de **toda** sessão, junto
da persona. A pergunta natural é se saber o que existe não sai caro a cada input.
Não sai, por dois motivos que se somam.

**Não é por input, é por sessão — e cacheado.** O bloco é estático dentro da
sessão e vive na parte mais estável do prompt, então paga uma vez como cache
write e depois é cache read, a ~0,1x. O que custaria de verdade seria injetar
algo novo a cada mensagem: aí o cache se perde, e é dele que vem a economia que o
painel de custo mostra.

**E já tem teto.** `knowledgeIndex` corta em 4.000 caracteres. Medido nesta
máquina: 163 documentos indexados, **35 entram** (3.996 chars), 128 ficam de
fora, resumidos como contagem. Com a prosa em volta, ~5.1 KB ≈ **1.377 tokens** —
contra os ~30k com que uma conversa abre, 4,6%.

E as 35 vagas não são as primeiras que aparecem: `SOURCE_RANK` ordena por
curadoria, e o resultado é que entra **tudo** que foi escrito à mão e sobra pouco
para o resto.

| Fonte | No catálogo | Só via `search_knowledge` |
| --- | --- | --- |
| `conhecimento` (escrito à mão) | 3 de 3 | — |
| `memória` | 16 de 16 | — |
| `product-team` | 4 de 4 | — |
| `skill` | 6 de 26 | 20 |
| `doc` (de repo) | — | 89 |
| `ferramenta` | — | 25 |

Que é o trade-off resolvido do jeito certo: o que alguém escreveu de propósito
está sempre à vista, e a cauda longa — 89 docs de repo, 25 scripts — fica a uma
busca de distância. Tornar o catálogo opcional economizaria 1,4k tokens cacheados
e custaria a única coisa que faz a regra "consulte antes de varrer" funcionar: um
agente que não sabe que a base existe não pergunta a ela. A falha é silenciosa —
ele varre o código por dois minutos para redescobrir uma armadilha já escrita.

### Ver agora o que foi escrito agora

A reindexação completa varre cinco raízes até profundidade 6 e leva ~310ms — é
barata por start e caríssima por chamada de ferramenta. Mas só uma dessas raízes
muda com o console no ar: `~/.claude/knowledge`, onde uma nota escrita hoje cai.
Antes, um documento salvo no meio de uma conversa ficava **invisível para a
ferramenta que existe para achá-lo** até alguém reiniciar o console — o que
transformava "anota isso no conhecimento" em algo que só surtia efeito depois de
um restart que ninguém lembra de fazer.

Então as três ferramentas de leitura chamam `refreshKnowledge()` antes de
responder: um walk daquele diretório, e um arquivo só é relido quando o mtime
dele parou de casar com a linha que o representa. Em regime custa **0–3ms e
escrita nenhuma**; um documento novo entra em ~50ms e a busca seguinte já o acha.
Apagado do disco, sai do índice.

A comparação é por mtime e nada mais. A segunda checagem óbvia — o tamanho ainda
casa? — não funciona aqui: `bytes` guarda o comprimento do **texto decodificado**
e o `stat` informa **bytes em disco**, e um único caractere acentuado faz os dois
divergirem para sempre. Todo documento daqui é em português, então essa checagem
reindexava a pasta inteira em cada chamada, silenciosamente.

O catálogo do system prompt é outra questão: ele é montado quando a sessão
começa. Ou seja, a nota escrita no meio da conversa é achável **pelas
ferramentas** na hora, e aparece no catálogo da conversa seguinte.

## Histórico

As conversas ficam em `~/.agent-console/` (`AGENT_CONSOLE_HOME` muda o lugar):
um diretório por sessão, com `meta.json` e um `transcript.jsonl` append-only.
Sem banco, sem schema pra migrar.

### Abrir uma conversa

Abrir uma conversa carrega **o fim dela**, não o arquivo inteiro. Antes disso a
maior conversa aqui mandava 8,4 MB e 5777 mensagens pro browser toda vez: ele
parseava tudo, montava tudo, e a view atravessava o histórico inteiro no caminho
até a última mensagem. Agora abre com 698 KB, e o que veio antes está atrás de
**"carregar mensagens anteriores"**, uma página por vez.

O corte é **por turno, com orçamento de bytes** — as duas coisas, porque nenhuma
funciona sozinha. Uma resposta aqui chega a cem mensagens de tráfego de
ferramenta, então "as últimas 200 mensagens" cai no meio do trabalho de alguém;
e um turno vai de uma frase a um megabyte, então contar turnos sozinho manda de
menos ou muito demais.

Cada janela viaja com o `offset` em que começa, e isso não é detalhe: o
`indices` de um turno é posição no transcript gravado, e apagar mensagem é
"remove a linha N". Uma janela lida como se começasse do zero apagaria a
mensagem errada. Vale pros dois caminhos — o `GET` e o replay do socket, que
manda um evento `history` com o offset antes das mensagens.

Carregar o anterior mantém a linha que você estava lendo no lugar, medindo a
distância a partir do fim: conteúdo que entra por cima empurra tudo pra baixo, e
medir a partir do topo te jogaria no meio de uma conversa que você não pediu.

A conversa é a coisa durável; os agentes vão e vêm. Reiniciar o servidor não
perde nada: a conversa volta na lista igual às outras, com o histórico no
próprio fio. Mandar uma mensagem coloca **um agente novo** atrás dela — mesma
conversa, mesmo id, mesmo transcript — e uma linha

```
———————————— archived ————————————
```

marca onde o agente anterior parou, **com a data e a hora** em que aquilo
aconteceu — numa conversa que você retoma ao longo de dias, "quando isso foi" é
a pergunta que você tem enquanto passa por essa linha. A data sai do próprio
marcador, que sempre carregou o horário. O agente de cima não tem contexto do de
baixo, e é por isso que a linha existe.

As duas ações moram no cabeçalho da conversa, uma de cada vez: **End agent**
encerra o agente e deixa a conversa (com o histórico) na lista; quando não há
agente, o mesmo lugar vira **Delete conversation**, que apaga do disco e pede
confirmação.

Imagens saem do JSONL: cada bloco base64 é gravado uma vez em `uploads/` e a
linha guarda só a URL. Um screenshot não vira megabytes de base64 relidos a cada
abertura.

## API

| Método | Rota | O quê |
| --- | --- | --- |
| `GET` | `/api/agents` | Agentes lidos de `~/.claude/agents` e `./.claude/agents` |
| `GET` | `/api/sessions` | Sessões vivas neste processo |
| `GET` | `/api/sessions/:id/context` | Quanto da janela está ocupado e por quê — `null` sem agente vivo |
| `POST` | `/api/sessions` | `{ agent, cwd, permissionMode, resume? }` — ou `{ conversation }` pra pôr um agente novo numa conversa existente |
| `DELETE` | `/api/sessions/:id` | Encerra o agente (a conversa fica) |
| `GET` | `/api/history` | Conversas em disco sem agente vivo |
| `GET` | `/api/history/:id/messages?before=` | Uma janela do transcript: `{ messages, offset, total }` |
| `DELETE` | `/api/history/:id` | Apaga a conversa do disco |
| `GET` | `/api/uploads/:file` | Imagens extraídas dos transcripts |
| `GET PUT DELETE` | `/api/avatars/:agent` | Foto de perfil do agente (`{ dataUrl }` no PUT) |
| `GET` | `/api/past-sessions?cwd=` | Transcripts já gravados em disco pelo SDK/CLI |
| `GET` | `/api/board` | A lista de tarefas, ou `null` se não houver nenhuma aberta |
| `GET` | `/api/board/history?limit=` | Listas já fechadas, da mais recente para a mais antiga |
| `POST` | `/api/board/tasks/:id/confirm` | Seu ok — para o cronômetro e grava o tempo |
| `POST` | `/api/board/tasks/:id/start` | Liga o cronômetro (pausa a que estava ativa) |
| `POST` | `/api/board/tasks/:id/reopen` | Desfaz a conclusão, mantendo o tempo medido |
| `POST` | `/api/board/tasks/:id/drop` | Sai da conta de progresso, continua na lista |
| `WS` | `/ws?session=<id>` | Stream da conversa |

Mensagens do cliente pelo WebSocket: `prompt`, `interrupt`, `permission_response`,
`set_permission_mode`. Do servidor: `session`, `history`, `state`, `message`,
`permission_request`, `permission_resolved`, `board`, `stderr`, `error`, `closed`.

`board` é o único evento que não pertence a uma sessão: vai para **todos** os
sockets, porque uma tarefa confirmada por um agente numa conversa tem que mover a
barra de quem está lendo outra. Ele não carrega payload — o cliente relê
`/api/board`, e assim continua existindo uma só fonte de verdade.

O `prompt` aceita `{ text, images?: [{ mediaType, data }] }` — `data` em base64,
`mediaType` entre png, jpeg, webp e gif.

Quem conecta depois recebe o fim do transcript — precedido de `history`, que diz
onde essa cauda começa — mais os pedidos de permissão pendentes, então dá pra
fechar e reabrir a aba sem perder nada.

## Privacidade

- Conversas, perfil, ajustes e tokens ficam em `~/.agent-console`, fora do
  repositório, e nunca são publicados.
- Publicar (Ajustes → GitHub) cria um commit novo na branch configurada, sem o
  histórico local, e recusa a publicação se encontrar banco, transcrição,
  arquivo de configuração pessoal ou segredo (token do Slack, GitHub, Anthropic,
  AWS, chave privada).
- Personagens passam por uma revisão que aponta o que parece privado antes de
  subir.
- As regras completas estão em `CLAUDE.md`.

## Ajustes

A aba ⚙ Ajustes lista cada funcionalidade opcional com o que ela faz e uma chave para ligar ou desligar, com o console rodando.

- A escolha fica em `~/.agent-console/config.json`, fora do repositório. O catálogo e os padrões estão em `server/src/features.ts`.
- Desligar vale na hora para a tela e para o que o servidor faz sozinho (pedidos, aviso diário, voz, busca).
- O que muda as ferramentas de um agente (Quadro, Base de conhecimento, Memória, Painéis) vale para conversas abertas depois da mudança: um agente recebe as ferramentas quando o processo dele sobe.
- Uma funcionalidade que depende de outra desligada aparece como "depende de: …" e fica parada até a outra voltar.

## Backup

`scripts/backup.sh` manda duas coisas para o OneDrive, para dois modos de falha
diferentes: **um** snapshot do SQLite, sobrescrito a cada dia (via `VACUUM INTO`,
que captura o `-wal` e não rasga no meio de uma escrita) e um espelho incremental
de `sessions`, `uploads`, `avatars` e do `~/.claude/knowledge`.

O snapshot não guarda histórico de propósito: o banco é projeção dos
transcripts, e é o espelho — que nunca apaga — quem responde "como estava na
terça". A cópia do banco existe para um disco morto não custar o arquivo, não
para viajar no tempo. Ela é gravada ao lado e movida para o lugar, nunca direto
por cima: com uma cópia só, uma execução que morresse no meio do `gzip` levaria
a única que existe, e você descobriria no dia em que precisasse. O espelho nunca apaga no destino — ele existe
para que um problema local não custe histórico, e isso inclui um problema local
que apaga coisas.

O cron chama `--if-needed` de hora em hora, e não uma vez por noite:

```
0 * * * * .../scripts/backup.sh --if-needed >> $HOME/.agent-console/backup.log 2>&1
```

Um tick fixo às 20h perde o dia inteiro sempre que a máquina está dormindo
naquele minuto — o cron nunca roda tarefa atrasada, e num notebook isso é a
maioria das noites. Foi o que aconteceu no dia 12: o WSL foi pausado às 19h47,
treze minutos antes do horário. Com a guarda, a pergunta passa a ser "o dia de
hoje já tem snapshot?", e a resposta vira um backup na primeira hora em que a
máquina estiver acordada. Quando não há o que fazer, sai calado: o log continua
com uma entrada por dia, não vinte e quatro.

## Retenção

`scripts/prune.sh` mantém uma **janela móvel de 30 dias**: a mensagem que passou
de 30 dias sai, em toda conversa — inclusive nas que ainda estão abertas. O que
decide é `server/src/scripts/prune.ts`; o shell só resolve o runtime, segura o
lock e sai.

O corte é por mensagem, não por conversa, e é essa a diferença que importa. Por
conversa, uma thread aberta em junho e respondida ontem nunca vence, e carrega
junho para sempre — o arquivo só encolhe quando alguém para de trabalhar. Por
mensagem, ela continua aberta sem o rabo de junho: o que sobra é sempre os
últimos 30 dias, mesmo no trabalho que não acaba. Quando a conversa inteira
passou do corte, ela sai completa em vez de virar casca vazia na barra lateral.

São quatro bases, tratadas como uma: a pasta `sessions/<id>/`, as tabelas
`sessions`/`messages`/`blocks`, o índice `blocks_fts` e as imagens em `uploads/`
que a mensagem apagada citava. Apagar de uma só deixa um rastro pior que a
conversa inteira — o transcript sai e a busca continua achando o texto dele. O
que não é conversa fica: conhecimento, quadro de tarefas, avatares e os
snapshots de página.

**Isto apara a cópia do console, não a memória do agente.** O contexto que o
agente retoma vem da sessão do SDK, em `~/.claude`, e não é tocado aqui — a mesma
fronteira que o botão de apagar mensagem da UI já respeita. O efeito colateral
real é outro: o que o `digest` e o `search_history` conseguem contar sobre junho
desaparece com junho. Se a abertura de uma conversa longa importa, a hora de
salvá-la em `knowledge` é antes de ela vencer.

### Por que ele fala com o servidor

Todo índice que o console distribui é uma **posição no arquivo**, e uma sessão
viva responde reconexão pela memória, não pelo disco. Aparar o arquivo por fora
deixaria a memória do servidor com mensagens que já não existem, e o próximo
delete vindo da UI cairia na linha errada. Então: servidor no ar, a remoção vai
pela API dele (`DELETE /api/history/:id/messages`), que é o caminho que chama
`forget()` antes de escrever — o mesmo que a UI usa. Servidor fora, não há
memória para dessincronizar e a remoção é feita localmente. O modo escolhido sai
no log, porque é ele que explica um resultado estranho depois.

Numa sessão viva o script nunca remove a conversa inteira, só apara até o osso:
arrancá-la por baixo do servidor deixaria um objeto de sessão sem lastro em
disco, que volta a gravar no próximo turno. Vazia e velha, a rodada seguinte com
o servidor parado a recolhe.

### As guardas

- **Dry-run é o padrão.** Apagar exige `--apply`.
- **Posição divergente não se toca.** Se o transcript tem 4.000 linhas e o banco
  3.998, a linha N do arquivo não é a N-ésima do banco, e aparar por índice
  apagaria mensagem errada, calado. O banco é espelho, adicionado depois dos
  primeiros transcripts, então essa divergência é possível de verdade: a conversa
  é pulada com aviso e o script sai com código 1.
- **Mensagem sem data não é apagada** — isso é defeito para olhar, não lixo.
- **A remoção é conferida.** `removeMessages` engole erro de banco de propósito,
  porque numa conversa em andamento o transcript é que manda; aqui as duas bases
  são recontadas depois e têm de bater entre si.

```bash
scripts/prune.sh                    # o que ela pegaria hoje
scripts/prune.sh --apply
scripts/prune.sh --days=60 --apply
scripts/prune.sh --apply --vacuum   # devolve o espaço ao disco; pede o servidor parado
```

```
30 * * * * .../scripts/prune.sh --apply --quiet --days=30 >> $HOME/.agent-console/prune.log 2>&1
```

`--days=30` está escrito na linha do cron de propósito, e não deixado no padrão:
a janela é a política, e política se lê no crontab sem abrir o script.

De hora em hora pelo mesmo motivo do backup, e no minuto 30 para não disputar o
disco com ele. A frequência não é o tamanho da janela — o corte é sempre de 30
dias, e a cadência só decide com que rapidez a mensagem que cruzou a linha sai de
fato. De hora em hora ela sai em até uma hora; uma passada por mês deixaria a
mensagem viver até 60 dias antes de alguém olhar. Sem nada vencido a rodada é uma
consulta agrupada, e com `--quiet` não escreve linha nenhuma: o log tem uma
entrada por vez que algo foi apagado.

Com o backup de pé, nada disto é perda definitiva — o espelho nunca apaga no
destino, então o que é recolhido aqui continua na nuvem.

## Limites conhecidos

- **O agente novo não herda o contexto do antigo.** Ele lê a conversa na tela
  como você, mas começa em branco — daí a linha `archived`. Dá pra mudar isso:
  `POST /api/sessions` aceita `resume` com um `sdkSessionId` e o `meta.json`
  guarda esse id; é só passar na hora de acordar a conversa.
- **Sem autenticação.** É pra rodar em `localhost`. Não exponha essa porta: quem
  alcançar o backend roda ferramentas na sua máquina.
- **Um quadro aberto por vez.** Não dá pra manter duas listas vivas em paralelo
  (trabalho e pessoal, por exemplo): `write_board` fecha a anterior. As nove
  ferramentas do board também viajam em toda sessão por causa do `alwaysLoad` —
  o preço de `report_task` estar na mão de qualquer agente. Se pesar, é uma
  linha em `board-tools.ts`.
- Os eventos de `stderr` vão só pro log do servidor, não pra tela.
- **Uma conversa de poucos turnos gigantes ainda abre pesada.** A janela corta
  entre turnos, e um turno é uma bolha — não dá pra mostrar meia. Numa conversa
  de 2 MB em 14 turnos, o fim já é metade do arquivo. O que resta ali é tráfego
  de ferramenta (`thinking`, `tool_use`, `tool_result`) que só a gaveta lê: as
  bolhas em si são 2% dos bytes. Mandar só a projeção das bolhas e buscar os
  blocos quando a gaveta abre é o próximo passo, se incomodar.
