FROM node:26.13.1-alpine AS dependencies
WORKDIR /src
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY services/fc-sessions/package.json services/fc-sessions/
RUN npm install --global "$(node -p 'require("./package.json").packageManager')" && pnpm --filter @yunlefun/fc-sessions install --prod --frozen-lockfile --ignore-scripts \
    && pnpm --filter @yunlefun/fc-sessions deploy --offline --prod --ignore-scripts /out

FROM node:26.13.1-alpine
WORKDIR /app/services/fc-sessions
COPY --from=dependencies /out/node_modules ./node_modules
COPY services/fc-sessions/*.mjs ./
COPY cloudfunctions/fc-api/lib/session-policy.js /app/cloudfunctions/fc-api/lib/
USER node
EXPOSE 8080
CMD ["node", "server.mjs"]
