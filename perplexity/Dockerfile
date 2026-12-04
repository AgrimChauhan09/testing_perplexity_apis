# Build frontend, then run Express (serves /dist + API on PORT)
FROM node:20-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build

FROM node:20-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY --from=build /app/dist ./dist
COPY server ./server
COPY company-sites ./company-sites
# Rochester module (server code, data, and the RAG pipeline it imports at runtime)
COPY rochester ./rochester
COPY scripts/install-discovery-deps.mjs ./scripts/install-discovery-deps.mjs
RUN node scripts/install-discovery-deps.mjs
EXPOSE 3001
CMD ["node", "server/index.js"]
