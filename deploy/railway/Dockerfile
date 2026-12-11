# PWIS single-container image for Railway (one profile per service).
# Railway builds this from the repo root: set RAILWAY_DOCKERFILE_PATH=deploy/railway/Dockerfile
# on the service. Mount a volume at /opt/data so memory and the vault survive redeploys.
FROM nousresearch/hermes-agent:v1.0.0
COPY hermes/ /opt/pwis/hermes/
COPY deploy/railway/10-pwis-seed /etc/cont-init.d/10-pwis-seed
USER root
RUN chmod 0755 /etc/cont-init.d/10-pwis-seed
CMD ["gateway", "run"]
