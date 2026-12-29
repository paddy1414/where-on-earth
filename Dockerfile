ARG BUILD_FROM=node:22-alpine
FROM ${BUILD_FROM}
WORKDIR /app
COPY package.json server.js scores.js ./
COPY public ./public
ENV NODE_ENV=production
EXPOSE 7790
CMD ["node", "server.js", "--port", "7790"]
