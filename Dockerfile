# syntax=docker/dockerfile:1
ARG NODE_IMAGE=node:24-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f
ARG RUNTIME_IMAGE=debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e
FROM ${NODE_IMAGE} AS build
WORKDIR /build
COPY package.json LICENSE README.md signin.sh Start-Manager.sh Stop-Manager.sh Status-Manager.sh ./
COPY frontend/package.json frontend/package-lock.json ./frontend/
RUN npm --prefix frontend ci --include=dev --no-audit --no-fund
COPY frontend/src/ ./frontend/src/
COPY frontend/index.html frontend/tsconfig.json frontend/vite.config.ts ./frontend/
COPY klee-api/ ./klee-api/
COPY scripts/ ./scripts/
COPY docs/ ./docs/
COPY deploy/ ./deploy/
# Never copy the host's configuration into the build context or image.
RUN node -e 'require("node:fs").writeFileSync("klee-config.json",JSON.stringify({gateway:{port:18887}}))' \
    && npm run build \
    && node deploy/docker/build.mjs

FROM ${NODE_IMAGE} AS codex
ARG CODEX_VERSION=0.174.0
RUN npm install --global --no-audit --no-fund @openai/codex@${CODEX_VERSION} \
    && npm cache clean --force

FROM ${RUNTIME_IMAGE} AS runtime
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates libstdc++6 libatomic1 \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --gid 1000 node \
    && useradd --uid 1000 --gid node --shell /bin/sh --create-home node
# Keep the complete official Codex package, including its helper and voice resources.
COPY --from=build /usr/local/bin/node /usr/local/bin/node
COPY --from=build /usr/local/LICENSE /usr/local/share/licenses/node/LICENSE
COPY --from=codex /usr/local/lib/node_modules/@openai/codex/ /usr/local/lib/node_modules/@openai/codex/
RUN ln -s /usr/local/lib/node_modules/@openai/codex/bin/codex.js /usr/local/bin/codex
WORKDIR /opt/klee-api
COPY --from=build --chown=node:node /release/ ./
COPY --chown=node:node deploy/docker/entrypoint.mjs deploy/docker/health.mjs ./deploy/docker/
RUN mv klee-config.json klee-config.defaults.json \
    && mkdir -p config runtime Gateway-Chat/data WorkBuddy-Chat/data Trae-Chat/data Qoder-Chat/data \
    && ln -s config/klee-config.json klee-config.json \
    && chown -R node:node config runtime Gateway-Chat WorkBuddy-Chat Trae-Chat Qoder-Chat \
    && chmod 700 config runtime Gateway-Chat/data WorkBuddy-Chat/data Trae-Chat/data Qoder-Chat/data
ENV NODE_ENV=production KLEE_CONTAINER=1 HOME=/home/node
USER node
EXPOSE 18897 18801 17874 17875 1455 18080
HEALTHCHECK --interval=10s --timeout=4s --start-period=40s --retries=3 CMD ["node", "deploy/docker/health.mjs"]
CMD ["node", "deploy/docker/entrypoint.mjs"]
