FROM node:22-alpine
WORKDIR /app
# The lockfile pins the exact dependency versions, so a rebuild does not change them.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY index.ts attachments.ts ./
EXPOSE 3001
CMD ["node", "--import", "tsx/esm", "index.ts"]
