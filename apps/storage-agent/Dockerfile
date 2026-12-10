FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
WORKDIR /opt/packages
COPY packages/filesystem-read ./filesystem-read
COPY packages/site-agent-contract ./site-agent-contract
COPY apps/storage-agent ./storage-agent
RUN pip install --no-cache-dir ./filesystem-read ./site-agent-contract ./storage-agent \
    && mkdir -p /var/lib/aap-storage-agent \
    && chown 65532:65532 /var/lib/aap-storage-agent \
    && chmod 0700 /var/lib/aap-storage-agent
USER 65532:65532
ENTRYPOINT ["yoao-storage-agent"]
CMD ["--config", "/etc/aap-storage-agent/agent.json"]
