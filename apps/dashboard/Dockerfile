FROM node:24-alpine
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
RUN npm run build && mkdir -p node_modules/.vite-temp && chown node:node node_modules/.vite-temp
ENV DASHBOARD_COMPOSE=true
USER node
EXPOSE 5173
CMD ["npm", "run", "preview", "--", "--host", "0.0.0.0"]
