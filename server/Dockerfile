FROM node:20-alpine

WORKDIR /app

COPY package.json package-lock.json* ./
RUN if [ -f package.json ]; then npm install --omit=dev; fi

COPY . .

ENV NODE_ENV=production
EXPOSE 8787
CMD ["node", "server.js"]
