FROM node:24-alpine AS dependencies
WORKDIR /app
COPY package*.json .
RUN npm ci --omit=dev

FROM alpine:3.25
RUN apk upgrade --no-cache && apk add --no-cache ca-certificates libstdc++ \
    && addgroup -g 1000 node && adduser -D -u 1000 -G node node
WORKDIR /app
COPY --from=dependencies /usr/local/bin/node /usr/local/bin/node
COPY --from=dependencies /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
ENV NODE_ENV=production SIMULATOR_HOST=0.0.0.0
USER node
EXPOSE 5001
CMD ["node", "--experimental-loader=@opentelemetry/instrumentation/hook.mjs", "--import=./src/tracing.js", "src/index.js"]
