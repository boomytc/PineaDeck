# Pinea Deck Product Guidelines

- Treat this directory as a standalone repository root; never reference parent workspaces, sibling directories, or personal absolute paths.
- Use local `.venv/` (`make install`) for all runtime, lint, and test commands (`make lint`, `make test`).
- Keep secrets, SSH key paths, Wi-Fi board IPs, and external project entries in `config.local.yaml` (ignored by git); never use `.env`.
- All product environment variables must use the `PINEA_DECK_*` prefix.
- Keep `/api/board/*` management endpoints strictly restricted to loopback clients with loopback `Host` and `Origin` validation; `/api/telemetry` remains read-only for USB/LAN board polling.
- Never uninstall or mutate preinstalled apps (`launcher`, `Sipeed`, `ModelBest`, `neucrack`, or `protected_app_ids`).
- Keep runtime scratch files inside `storage/` and preserve `storage/.gitignore` in `make clean`.
- Quote all remote SSH arguments with `shlex.quote` and sync board flash (`os.sync()`) after write/delete/power actions.
