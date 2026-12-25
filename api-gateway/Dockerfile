# Étape 1 : installer les dépendances
FROM node:24-alpine AS build
WORKDIR /app
COPY api-gateway/package*.json ./
RUN npm ci --omit=dev

# Étape 2 : image finale, avec seulement le nécessaire
FROM node:24-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY api-gateway/ ./
COPY proto /proto
USER node
EXPOSE 3000 9100
CMD ["node", "index.js"]