# Trocar a instalação da VPS para este fork

Mantém: unit systemd de usuário `9router` (127.0.0.1:20128), banco `~/.9router/db/data.sqlite`, contas conectadas.
Script: `docs/vps-fork-swap.sh` (`install` / `rollback`). **Não executar sem ordem do Gabriel.**

## Procedimento
1. `systemctl --user cat 9router` — conferir o `ExecStart` atual (binário `~/.local/bin/9router`).
2. `bash docs/vps-fork-swap.sh install` (de dentro de um clone do fork, na branch a publicar). O script:
   - para o serviço e copia `~/.9router/db` para `~/.9router/backup-<data>/`;
   - clona/atualiza o fork em `~/projects/9router-fork`, `npm ci`, `npm run build`;
   - grava um drop-in `~/.config/systemd/user/9router.service.d/fork.conf` com `ExecStart` novo
     (`node server.js` do build standalone, `HOSTNAME=127.0.0.1 PORT=20128`), sem tocar na unit original;
   - `daemon-reload`, sobe o serviço e confere `GET /api/health`.
3. Conferir no painel que as contas continuam conectadas e que `/api/usage/summary` responde com chave.
4. Se algo falhar: `bash docs/vps-fork-swap.sh rollback` — remove o drop-in, restaura o último backup do banco só se pedido (`RESTORE_DB=1`) e volta para `~/.local/bin/9router`.

Notas: o banco é compartilhado (mesmo caminho); as migrações do fork são aditivas, mas por isso o backup vem antes. Variáveis (`JWT_SECRET`, `INITIAL_PASSWORD`, ...) continuam vindo da unit original (`EnvironmentFile`/`Environment`), o drop-in só troca o `ExecStart`.
