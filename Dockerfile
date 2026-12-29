FROM node:22-alpine
WORKDIR /app
COPY . .

ENV PORT=80
ENV APP_VERSION=1.0.3

EXPOSE 80
CMD ["node", "server.js"]
