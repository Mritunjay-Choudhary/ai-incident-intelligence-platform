FROM node:24-alpine

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY prisma ./prisma
COPY prisma.config.ts tsconfig.prisma.json ./
COPY src ./src

ENV NODE_ENV=production
EXPOSE 3002

CMD ["npm", "start"]
