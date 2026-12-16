FROM node:22-alpine
WORKDIR /app
COPY package.json .
RUN npm install --omit=dev
COPY *.ts ./
# Token volume mounts here; owned by the unprivileged user the service runs as.
RUN mkdir -p /data && chown node:node /data
USER node
EXPOSE 3002
CMD ["node", "--import", "tsx/esm", "index.ts"]
