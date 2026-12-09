ARG PLAYWRIGHT_VERSION
FROM node:26.13.1-bookworm-slim AS node
FROM mcr.microsoft.com/playwright:v${PLAYWRIGHT_VERSION}-noble
COPY --from=node /usr/local/bin/node /usr/local/bin/node
RUN apt-get update \
    && apt-get install -y --no-install-recommends attr build-essential python3 \
    && rm -rf /var/lib/apt/lists/* \
    && npm install --global pnpm@11.20.0
WORKDIR /work
ENV CI=true
CMD ["sh", "-c", "pnpm install --frozen-lockfile && pnpm typecheck:e2e && pnpm test:e2e"]
