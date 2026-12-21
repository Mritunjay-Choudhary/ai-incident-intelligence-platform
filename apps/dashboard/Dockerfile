FROM node:24-alpine AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
RUN npm run build && mkdir -p node_modules/.vite-temp && chown node:node node_modules/.vite-temp

FROM alpine:3.25
RUN apk upgrade --no-cache && apk add --no-cache ca-certificates libstdc++ \
    && addgroup -g 1000 node && adduser -D -u 1000 -G node node
WORKDIR /app
COPY --from=build /usr/local/bin/node /usr/local/bin/node
COPY --from=build /app /app
ENV DASHBOARD_COMPOSE=true
USER node
EXPOSE 5173
CMD ["node", "node_modules/vite/bin/vite.js", "preview", "--host", "0.0.0.0"]
