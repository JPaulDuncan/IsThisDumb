FROM node:22-alpine
WORKDIR /app
COPY . .
ENV PORT=15730
EXPOSE 15730
VOLUME ["/app/data"]
CMD ["node", "server.js"]
