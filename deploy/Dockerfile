# syntax=docker/dockerfile:1
#
#   docker build -f deploy/Dockerfile --target app -t muxledger .
#   docker build -f deploy/Dockerfile --target dashboard -t muxledger-dashboard .
#
# Who cannot name a target (Render) names it here: app, dashboard, render, or render-dashboard.
ARG MUXLEDGER_IMAGE=app

# Whatever is made here is JavaScript, so it is made on the processor at hand, for whichever it is to run on:
#   docker build --platform linux/amd64 ...
FROM --platform=$BUILDPLATFORM node:24-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5 AS base
RUN corepack enable && corepack prepare pnpm@10.33.0 --activate
WORKDIR /repo

# ---------------------------------------------------------------- dependencies
FROM base AS manifests
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/api/package.json packages/api/
COPY packages/core/package.json packages/core/
COPY packages/ingestor/package.json packages/ingestor/
COPY packages/reconciler/package.json packages/reconciler/
COPY packages/sdk-js/package.json packages/sdk-js/
COPY packages/stellar/package.json packages/stellar/
COPY packages/webhooks/package.json packages/webhooks/
COPY packages/withdrawals/package.json packages/withdrawals/
COPY apps/muxledger/package.json apps/muxledger/
COPY apps/dashboard/package.json apps/dashboard/
COPY apps/acme/package.json apps/acme/
COPY apps/checkout/package.json apps/checkout/
COPY test/package.json test/

# Exactly what the lockfile says. Install scripts of dependencies do not run.
FROM manifests AS dependencies
RUN --mount=type=cache,id=pnpm,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile --ignore-scripts

# The same for what runs in production. (`pnpm deploy` would resolve versions afresh.)
FROM manifests AS production
RUN --mount=type=cache,id=pnpm,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile --ignore-scripts --prod --filter "@muxledger/app..."
RUN rm -rf apps/dashboard apps/acme apps/checkout test

# What the example of a business runs on, exactly as the lockfile says: apps/acme/README.md.
FROM manifests AS acme-dependencies
RUN --mount=type=cache,id=pnpm,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile --ignore-scripts --prod --filter "@muxledger/acme..."

# What Checkout runs on, the same way: apps/checkout/README.md.
FROM manifests AS checkout-dependencies
RUN --mount=type=cache,id=pnpm,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile --ignore-scripts --prod --filter "@muxledger/checkout..."

# ---------------------------------------------------------------- build
FROM dependencies AS build
COPY tsconfig.json tsconfig.base.json ./
COPY packages packages
COPY apps apps
RUN pnpm build:ts
# The wallet's code for Checkout's pay page, bundled: apps/checkout/public/wallet.js.
RUN cd apps/checkout && node build.mjs
RUN mkdir /out /empty && tar -c packages/*/dist apps/muxledger/dist | tar -x -C /out

FROM build AS build-dashboard
ENV NEXT_TELEMETRY_DISABLED=1
RUN pnpm --filter @muxledger/dashboard build

# ---------------------------------------------------------------- services and CLI
FROM node:24-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5 AS app
ENV NODE_ENV=production
WORKDIR /app
COPY --from=production --chown=root:root /repo ./
COPY --from=build --chown=root:root /out ./
COPY deploy/migrations ./migrations
COPY contracts/artifacts ./contracts
ENV MIGRATIONS_DIR=/app/migrations CONTRACT_ARTIFACTS=/app/contracts
USER node
EXPOSE 8080 9090
ENTRYPOINT ["node", "--enable-source-maps", "apps/muxledger/dist/main.js"]
CMD ["serve"]

# ---------------------------------------------------------------- dashboard
FROM node:24-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5 AS dashboard
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PORT=3000 HOSTNAME=0.0.0.0
WORKDIR /app
COPY --from=build-dashboard /repo/apps/dashboard/.next/standalone ./
COPY --from=build-dashboard /repo/apps/dashboard/.next/static ./apps/dashboard/.next/static
USER node
EXPOSE 3000
CMD ["node", "apps/dashboard/server.js"]

# ---------------------------------------------------------------- an example of a business: apps/acme/README.md
FROM node:24-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5 AS acme
ENV NODE_ENV=production
WORKDIR /repo
COPY --from=acme-dependencies --chown=root:root /repo ./
COPY --from=build --chown=root:root /repo/packages/sdk-js/dist ./packages/sdk-js/dist
COPY --from=build --chown=root:root /repo/apps/acme/dist ./apps/acme/dist
COPY apps/acme/public ./apps/acme/public
COPY --from=build --chown=node:node /empty /data
WORKDIR /repo/apps/acme
USER node
EXPOSE 4000
CMD ["node", "dist/main.js"]

# ---------------------------------------------------------------- pay links: apps/checkout/README.md
FROM node:24-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5 AS checkout
ENV NODE_ENV=production
WORKDIR /repo
COPY --from=checkout-dependencies --chown=root:root /repo ./
COPY --from=build --chown=root:root /repo/packages/sdk-js/dist ./packages/sdk-js/dist
COPY --from=build --chown=root:root /repo/packages/stellar/dist ./packages/stellar/dist
COPY --from=build --chown=root:root /repo/apps/checkout/dist ./apps/checkout/dist
COPY --from=build --chown=root:root /repo/apps/checkout/public ./apps/checkout/public
COPY --from=build --chown=node:node /empty /data
WORKDIR /repo/apps/checkout
USER node
EXPOSE 4100
CMD ["node", "dist/main.js"]

# ---------------------------------------------------------------- everything in one process: docs/render.md
FROM app AS render
COPY --chown=root:root deploy/render/start.sh deploy/render/database.mjs ./
USER root
RUN printf '#!/bin/sh\nexec sh /app/start.sh "$@"\n' > /usr/local/bin/muxledger \
 && chmod 755 /usr/local/bin/muxledger
USER node
ENTRYPOINT ["sh", "start.sh"]
CMD ["serve"]

# Render says where the API is in its private network, as host:port.
FROM dashboard AS render-dashboard
CMD ["sh", "-c", "export MUXLEDGER_API_URL=\"${MUXLEDGER_API_URL:-http://$MUXLEDGER_API_HOSTPORT}\"; exec node apps/dashboard/server.js"]

# The one that was named.
FROM ${MUXLEDGER_IMAGE}
