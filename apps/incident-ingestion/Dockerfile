FROM node:24-alpine AS build

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY prisma ./prisma
COPY prisma.config.ts tsconfig.prisma.json ./
COPY src ./src
RUN DIRECT_URL=postgresql://placeholder:placeholder@127.0.0.1:1/placeholder npm run prisma:build

FROM alpine:3.25
RUN apk upgrade --no-cache && apk add --no-cache ca-certificates libstdc++ openssl \
    && addgroup -g 1000 node && adduser -D -u 1000 -G node node
WORKDIR /app
COPY --from=build /usr/local/bin/node /usr/local/bin/node
COPY --from=build /app /app

ENV NODE_ENV=production INGESTION_HOST=0.0.0.0
USER node
EXPOSE 3002

CMD ["node", "--dns-result-order=ipv4first", "--no-network-family-autoselection", "src/index.js"]
