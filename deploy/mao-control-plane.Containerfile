ARG BASE_IMAGE=oven/bun:1.5.0

FROM ${BASE_IMAGE} AS build
ENV PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
WORKDIR /app
COPY package.json bun.lock ./
COPY frontend/package.json frontend/package.json
COPY apps/interactive-interface/package.json apps/interactive-interface/package.json
RUN bun install --frozen-lockfile --ignore-scripts --filter @mao/web
COPY . .
RUN bun --bun run --cwd frontend build
RUN mkdir -p /production/frontend /production/apps/interactive-interface \
    && cp package.json bun.lock /production/ \
    && cp frontend/package.json /production/frontend/ \
    && cp apps/interactive-interface/package.json /production/apps/interactive-interface/ \
    && cd /production \
    && bun install --frozen-lockfile --ignore-scripts --production --linker hoisted --filter machine-agent-org-ui
RUN bun --no-env-file --no-install tools/stage-control-plane.ts /production /runtime

FROM ${BASE_IMAGE}
ENV PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
RUN rm -f /usr/local/bun-node-fallback-bin/node && test -z "$(command -v node)"
WORKDIR /app
COPY --from=build /runtime /app
RUN bun --no-env-file --no-install tools/prompt-index.ts --check \
    && bun --no-env-file --no-install backend/src/cli.ts --help >/dev/null
ENV FACTORY_ROOT=/var/lib/mao \
    FACTORY_DB_PATH=/var/lib/mao/factory.db \
    BUSINESS_DB_PATH=/var/lib/mao/factory.db \
    MAO_WEB_DIST=/app/frontend/dist \
    HOST=0.0.0.0 \
    PORT=3000
EXPOSE 3000
CMD ["bun", "run", "backend/src/index.ts"]
