FROM node:20-alpine
WORKDIR /app
COPY package.json server.js ./
RUN mkdir -p cache && chown -R node:node /app
USER node
ENV PORT=7860
EXPOSE 7860
CMD ["node", "server.js"]
