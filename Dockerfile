# The coordinator's container (ADR-0041). The frozen circuit is compiled here from circuit/, and the coordinator
# refuses to start unless the r1cs has the frozen SHA-256, so the image cannot check uploads against anything else.
FROM node:22-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY circuit ./circuit
COPY scripts ./scripts
COPY coordinator ./coordinator
RUN node scripts/compile.mjs && rm -rf build/joinsplit_32_js
ENV STORAGE=r2 \
    CEREMONY_DIR=/data \
    CEREMONY_R1CS=/app/build/joinsplit_32.r1cs \
    CEREMONY_PTAU=/data/pot_final.ptau \
    PORT=8787
EXPOSE 8787
CMD ["node", "coordinator/main.mjs"]
