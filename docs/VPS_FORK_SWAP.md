# Trocar a instalação da VPS para este fork

Mantém: unit `9router` (127.0.0.1:20128), banco `~/.9router/db/data.sqlite`, contas, chave de API, `jwt-secret` e `machine-id` (tudo em `~/.9router`, só copiado para backup).
Script: `docs/vps-fork-swap.sh` (`install` / `rollback`). **Não executar sem ordem do Gabriel.**

A unit `9router` de hoje é **transiente** (criada com `systemd-run`, `Restart=no`, sem arquivo em disco): ao parar, ela some. Por isso o script não usa drop-in: `install` grava um arquivo `~/.config/systemd/user/9router.service` real, e `rollback` apaga esse arquivo e recria a unit transiente com o comando original (`~/.local/bin/9router -H 127.0.0.1 -p 20128 -n --skip-update`).

## Procedimento
1. `systemctl --user show 9router -p ExecStart` — conferir o comando atual.
2. `bash docs/vps-fork-swap.sh install` (clona/atualiza o fork em `~/projects/9router-fork`, `npm ci`, `npm run build` **com o serviço antigo ainda no ar**; só então para, copia `~/.9router/db` para `~/.9router/backup-<data>/`, grava a unit nova, sobe e confere `GET /api/health`). O servidor sobe como o CLI sobe (`custom-server.js`, `--max-old-space-size=6144`, `HOSTNAME=127.0.0.1`, `PORT=20128`, mesmo `PATH` da unit atual).
3. Se o health falhar, o script faz o rollback sozinho. Conferir no painel as contas e `/api/usage/summary` com chave.
4. Voltar manualmente: `bash docs/vps-fork-swap.sh rollback` (banco só é restaurado com `RESTORE_DB=1`).

O fork não sobe sozinho após reboot (a unit antiga também não): para isso, `systemctl --user enable 9router`.
Testado em cópia (unit `9router-test`, porta 20199, `DATA_DIR` temporário): install, rollback, install com build ausente e install com servidor que morre (volta sozinho).
Variáveis de teste: `SVC PORT DATA_DIR UNIT_DIR FORK_DIR SKIP_BUILD ORIG_CMD`.
