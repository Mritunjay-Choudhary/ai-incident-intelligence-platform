FROM node
WORKDIR /app
COPY package*.json .
RUN npm install
COPY . .
EXPOSE 5001
CMD ["node", "--experimental-loader=@opentelemetry/instrumentation/hook.mjs", "--import=./src/tracing.js", "src/index.js"]
