# syntax=docker/dockerfile:1

FROM docker.io/library/node:24-bookworm-slim AS build

WORKDIR /app

RUN npm install --global pnpm@11.29.1

COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile

COPY tsconfig.json ./
COPY src ./src
COPY mapping.default.json ./

RUN pnpm run build
RUN pnpm prune --prod


FROM docker.io/library/node:24-bookworm-slim AS runtime

ENV NODE_ENV=production
WORKDIR /app

COPY --from=build /app/package.json ./package.json
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/mapping.default.json ./mapping.default.json

USER node

ENTRYPOINT ["node", "/app/dist/index.js"]
CMD ["--help"]
