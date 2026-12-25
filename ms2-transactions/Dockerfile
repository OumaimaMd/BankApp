# Étape 1 : installer les dépendances
FROM node:24-alpine AS build
WORKDIR /app
COPY ms2-transactions/package*.json ./
RUN npm ci --omit=dev

# Étape 2 : image finale, avec seulement le nécessaire
FROM node:24-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY ms2-transactions/ ./
COPY proto /proto
RUN mkdir -p data && chown node:node data
USER node
EXPOSE 50052 9100
CMD ["node", "index.js"]