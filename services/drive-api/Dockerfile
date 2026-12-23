FROM node:22-alpine
WORKDIR /app
# The lockfile pins the exact dependency versions, so a rebuild does not change them.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY *.ts ./
# Token volume mounts here; owned by the unprivileged user the service runs as.
RUN mkdir -p /data && chown node:node /data
USER node
EXPOSE 3003
CMD ["node", "--import", "tsx/esm", "index.ts"]
