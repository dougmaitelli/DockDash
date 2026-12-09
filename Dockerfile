# Stage 1: Build
ARG APP_REPO
ARG APP_VERSION=dev
FROM node:26-alpine AS builder
ARG APP_REPO
ARG APP_VERSION

WORKDIR /app

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN apk add --no-cache python3 make g++ && \
    npm install --global pnpm@11.20.0 && pnpm install --frozen-lockfile

COPY . .
RUN pnpm run build

# Prune devDependencies before copying to runner
RUN CI=true pnpm install --prod --ignore-scripts --frozen-lockfile

# Stage 2: Production
FROM node:26-alpine AS runner
ARG APP_REPO
ARG APP_VERSION=dev

WORKDIR /app

COPY --from=builder /app/dist/. ./
COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/drizzle ./drizzle

RUN apk add --no-cache nmap attr

RUN mkdir -p /app/data

VOLUME ["/app/data"]

EXPOSE 3001

ENV LOG_LEVEL=info
ENV NODE_ENV=production
ENV APP_REPO=$APP_REPO
ENV APP_VERSION=$APP_VERSION
ENV PORT=3001
ENV DOCKER_HOSTS=unix:///var/run/docker.sock
ENV NETWORK_CIDRS=192.168.0.1/24
ENV DB_PATH=/app/data/dockdash.db
ENV HEALTH_CHECK_INTERVAL=30000
ENV RESOURCE_MONITOR_INTERVAL=5000
ENV UPDATE_CHECK_INTERVAL=3600000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget --no-verbose --tries=1 --spider http://localhost:${PORT}/api/health/ready || exit 1

CMD ["node", "server/index.js"]
