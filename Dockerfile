FROM node:22-slim AS builder
WORKDIR /app

COPY package.json package-lock.json tsconfig.json ./
RUN npm ci --no-audit --no-fund --maxsockets=15 --fetch-retries=5 --fetch-timeout=600000

COPY src ./src
RUN npm run build && npm prune --omit=dev && npm cache clean --force

FROM node:22-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production

COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
USER node

EXPOSE 3000
CMD ["node", "dist/server.js"]
