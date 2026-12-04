# Kinsen IT Helpdesk image.
#
# SECURITY (M31.1, 2026-12-01): the build copies ONLY the paths named below. Never add `COPY . .` or
# `COPY --from=builder /app ./`: the build folder on the server also holds database dumps, legacy-migration
# attachments and backups that must never enter an image. `.dockerignore` is deny-by-default as a second
# barrier, and scripts/security/scan-forbidden.sh fails the build if forbidden files reach /app anyway.
# Adding a path: add it here AND to the allowlist in .dockerignore, then run `sh scripts/security/scan-image.sh <image>`.

FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci

FROM node:22-alpine AS builder
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
# --- explicit allowlist (application source, configuration, schema and migrations) ---
COPY package.json package-lock.json next.config.ts tsconfig.json postcss.config.mjs tailwind.config.ts middleware.ts ./
COPY app ./app
COPY components ./components
COPY lib ./lib
COPY hooks ./hooks
COPY types ./types
COPY public ./public
COPY prisma/schema.prisma ./prisma/schema.prisma
COPY prisma/migrations ./prisma/migrations
# Only the operational CLI that `npm run ops:build` bundles (see package.json); no other script is part of the image.
COPY scripts/working-days-backfill ./scripts/working-days-backfill
# Build-time guard on the copied source, before anything is built from it.
RUN --mount=type=bind,source=scripts/security/scan-forbidden.sh,target=/tmp/scan-forbidden.sh \
    sh /tmp/scan-forbidden.sh --root /app
RUN npx prisma generate
RUN npm run build
# Operational CLIs compiled to plain Node (dist/ops/*.cjs). Their only
# non-builtin runtime dependency is @prisma/client, so they run in ANY image
# stage with `node dist/ops/<tool>.cjs …` — no tsx / dev dependencies needed.
RUN npm run ops:build

# One-off operational tasks ONLY (prisma migrate deploy, the approval-gated
# working-days backfill and its validation). Never started by
# `docker compose up` — it sits behind the "ops" Compose profile and runs
# exclusively via `docker compose --profile ops run --rm kinsen-helpdesk-ops …`.
# See docs/working-days-deployment.md. Nothing in this stage (or any other)
# performs a data backfill at application startup.
FROM builder AS ops
ENV NODE_ENV=production
CMD ["node", "dist/ops/working-days-backfill.cjs", "status"]

# The application image — still the default/last stage, so `build: .` keeps building exactly this.
# Runtime allowlist: what `next start`, `prisma migrate deploy` and `node dist/ops/*.cjs` need.
FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=3000

COPY --from=builder /app/package.json /app/package-lock.json /app/next.config.ts /app/tsconfig.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/.next ./.next
COPY --from=builder /app/public ./public
COPY --from=builder /app/prisma ./prisma
COPY --from=builder /app/dist ./dist
# Final guard on the runtime tree.
RUN --mount=type=bind,source=scripts/security/scan-forbidden.sh,target=/tmp/scan-forbidden.sh \
    sh /tmp/scan-forbidden.sh --root /app

EXPOSE 3000
CMD ["npm", "run", "start"]
