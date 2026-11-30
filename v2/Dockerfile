FROM oven/bun:1.3.14 AS dependencies
WORKDIR /app/v2
COPY v2/package.json v2/bun.lock ./
RUN bun install --frozen-lockfile --production

FROM oven/bun:1.3.14 AS frontend
WORKDIR /app
COPY package.json bun.lock ./
COPY packages ./packages
COPY addons ./addons
RUN bun install --frozen-lockfile
COPY tsconfig.json ./
COPY v2 ./v2
RUN bun run v2:build-web

FROM oven/bun:1.3.14-slim
WORKDIR /app
ENV NODE_ENV=production
ARG LINCHKIT_RELEASE_REVISION=dev
ENV LINCHKIT_RELEASE_REVISION=$LINCHKIT_RELEASE_REVISION
COPY --from=dependencies /app/v2/node_modules ./v2/node_modules
COPY v2 ./v2
COPY --from=frontend /app/v2/web/dist ./v2/web/dist
USER bun
EXPOSE 3182
CMD ["bun", "v2/web.ts"]
