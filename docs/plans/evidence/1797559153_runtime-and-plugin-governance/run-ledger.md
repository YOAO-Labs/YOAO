# 1797559153 Runtime and Plugin Governance Run Ledger

Baseline commit: `335309206` (`deploy/deploy-opt` branched from `dev`).
Hardware: Linux x86_64, 2x NVIDIA GeForce RTX 3090 (`GPU-0d0ff398-3fa6-778c-8611-a45fbadecabb`, `GPU-ac5e7f45-7a36-c3f8-1f65-a54f28bfcd31`).

## G01 — Unified credential initialization & per-process scoping

- Implementation:
  - Added unified CLI [yoao-init.py](../../../../scripts/ops/yoao-init.py) and library [yoao_credentials.py](../../../../scripts/ops/yoao_credentials.py) supporting `init`, `check`, `rotate`, `backup`, `restore`, and `grants-plan` across `compose` and `bare-metal`.
  - Added `_FILE` mutual exclusion (`resolve_optional_secret`) and `CONNECTOR_ENCRYPTION_KEY_FILE` in [config.py](../../../../apps/api/app/config.py) and [crypto.py](../../../../apps/api/app/core/crypto.py).
  - Enabled two-phase `MultiFernet` key rotation (`new_key,old_key`) and `reencrypt_*` helpers in format adapter, notification channel, and storage-gateway connector crypto modules.
  - Scoped `FORMAT_ADAPTER_ENCRYPTION_KEY_FILE` and `NOTIFICATION_CHANNEL_ENCRYPTION_KEY_FILE` strictly to actual consumers via read-only bind mounts in Compose files and cleared them from `*private-env`.
- Verification:
  - `uv run pytest ../../scripts/tests/test_yoao_init.py ../../scripts/tests/test_compose_mail.py tests/test_assembly_compose_overlays.py ../storage-gateway/tests/test_config.py ../storage-gateway/tests/test_connector_credential_fingerprint.py -v`: 42 passed.
  - Verified fresh install (`manual_internal_keys_required=0`, `unexpected_rotations=0`, `0700` dir, `0600` secret files), existing-data missing-key fail-closed, overly permissive permission fail-closed, mutual exclusion, backup/restore integrity, real consumer decryption & two-phase rotation (format, notifications, connector, GPU Ed25519), and `docker compose config --format json` consumer scoping.
