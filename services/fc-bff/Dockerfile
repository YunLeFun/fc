FROM node:26.13.1-alpine AS dependencies
WORKDIR /src
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY services/fc-bff/package.json services/fc-bff/
RUN npm install --global "$(node -p 'require("./package.json").packageManager')" && pnpm --filter @yunlefun/fc-bff install --prod --frozen-lockfile --ignore-scripts \
    && pnpm --filter @yunlefun/fc-bff deploy --offline --prod --ignore-scripts /out

FROM node:26.13.1-alpine
WORKDIR /app
COPY --from=dependencies /out/node_modules ./node_modules
COPY cloudfunctions/fc-api/lib/app.js cloudfunctions/fc-api/lib/oidc.js cloudfunctions/fc-api/lib/repository.js cloudfunctions/fc-api/lib/saves.js cloudfunctions/fc-api/lib/session-client.js ./cloudfunctions/fc-api/lib/
COPY services/fc-bff/server.mjs ./services/fc-bff/
COPY services/fc-sessions/policy.mjs services/fc-sessions/store.mjs ./services/fc-sessions/
COPY services/fc-saves/server.mjs ./services/fc-saves/
USER node
EXPOSE 8080
CMD ["node", "services/fc-bff/server.mjs"]
