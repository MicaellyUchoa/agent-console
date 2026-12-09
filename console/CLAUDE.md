# Regras do repositório

## Privacidade (fixo, não negociável)

- **Histórico de conversas nunca sobe.** Nem transcrições (`*.jsonl`), nem o banco
  (`*.db`), nem nada de `~/.agent-console` (conversas, perfil, ajustes, tokens,
  triagem, anexos, avatares).
- **Respostas pessoais nunca sobem.** O perfil da primeira configuração
  (`perfil.json`) e os ajustes (`config.json`) são de cada pessoa.
- **Publicar é sempre um commit novo e sem histórico local**, feito pelos Ajustes
  (`server/src/publish.ts`). Não use `git push` deste repositório para o remoto:
  o histórico local pode ter passado por arquivos pessoais.
- **Personagem só sobe com revisão.** A tela mostra o que parece privado (nome de
  colega, cliente, contrato, valor, e-mail) antes de publicar; o que for apontado
  sai do texto antes.
- Ao mudar onde o console grava dados, atualize junto `FORBIDDEN_PATHS` em
  `server/src/publish.ts` e o `.gitignore`.
