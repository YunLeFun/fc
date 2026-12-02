FROM node:26.13.1-alpine AS dependencies
WORKDIR /src
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY services/fc-saves/package.json services/fc-saves/
RUN npm install --global "$(node -p 'require("./package.json").packageManager')" && pnpm --filter @yunlefun/fc-saves install --prod --frozen-lockfile --ignore-scripts \
    && pnpm --filter @yunlefun/fc-saves deploy --offline --prod --ignore-scripts /app

FROM node:26.13.1-alpine
WORKDIR /app
COPY --from=dependencies /app/node_modules ./node_modules
COPY services/fc-saves/server.mjs ./
USER node
EXPOSE 8080
CMD ["node", "server.mjs"]
