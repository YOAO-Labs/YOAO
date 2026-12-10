FROM python:3.12-slim-bookworm@sha256:782412e85d0f0984994c290652577d4018aff08145c85b262bb63dc0c7522254

ENV VIRTUAL_ENV=/opt/venv \
    UV_PROJECT_ENVIRONMENT=/opt/venv \
    PATH="/opt/venv/bin:$PATH" \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    ASSETS_SOURCE_HOST=0.0.0.0 \
    ASSETS_SOURCE_PORT=8767

RUN python -m pip install --no-cache-dir "uv==0.11.29" \
    && groupadd --system --gid 10003 storage-gateway \
    && useradd --system --uid 10003 --gid storage-gateway --home-dir /nonexistent storage-gateway

WORKDIR /app
COPY apps/storage-gateway/pyproject.toml apps/storage-gateway/uv.lock ./apps/storage-gateway/
COPY apps/storage-gateway/src/ ./apps/storage-gateway/src/
COPY packages/audit-contract/pyproject.toml ./packages/audit-contract/
COPY packages/audit-contract/src/ ./packages/audit-contract/src/
COPY apps/media/pyproject.toml ./apps/media/
COPY apps/media/src/ ./apps/media/src/
WORKDIR /app/apps/storage-gateway
RUN uv venv /opt/venv \
    && uv sync --locked --no-dev --extra server --no-editable \
    && chown -R 10003:10003 /app /opt/venv

USER 10003:10003
EXPOSE 8767
HEALTHCHECK --interval=30s --timeout=3s --start-period=30s --retries=3 \
    CMD ["python", "-c", "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8767/ready', timeout=2)"]
CMD ["python", "-m", "yoao_storage_gateway_runtime"]
