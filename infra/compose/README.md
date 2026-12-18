# Compose overlays

Primary entrypoints stay at the repository root:

- `docker-compose.yml` (development stack)
- `docker-compose.prod.yml` (production overlay on `docker-compose.yml`)
- `docker-compose.lan-prod.yml` (LAN production stack)

Optional module splits, development overrides, compact worker sizing (`docker-compose.compact.yml`), and experiment files live under `infra/compose/`.

## Path resolution rule

All files in `infra/compose/` keep build contexts, volume paths, and default secret file paths relative to the **repository root** (`.` and `./...`):

- **Stacked on a root Compose file** (default): Compose uses the first `-f` file's parent (the repository root) automatically.
  ```sh
  docker compose -f docker-compose.yml -f infra/compose/docker-compose.identity.yml up -d
  ```
- **Standalone invocation** (no root Compose file first): pass `--project-directory .` from the repository root so relative paths resolve against the repository root.
  ```sh
  docker compose --project-directory . -f infra/compose/docker-compose.assets-source.yml config
  ```

All Compose files in the root and `infra/compose/` are registered in `apps/api/app/assembly/modules/` and verified by `apps/api/tests/test_assembly_compose_overlays.py`.
