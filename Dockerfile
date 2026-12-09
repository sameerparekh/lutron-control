# lutron-control: the wind guard for the Caséta outlet. Built and run by compose.yaml.
FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json ./
COPY server/package.json server/
RUN npm ci --workspace server --include-workspace-root
COPY server/tsconfig*.json server/
COPY server/src server/src
RUN npm run build -w server

FROM node:22-slim
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
COPY server/package.json server/
RUN npm ci --workspace server --omit=dev && npm cache clean --force
COPY --from=build /app/server/dist server/dist
WORKDIR /app/server
# The hold survives restarts here (config: STATE_DIR); compose.yaml mounts a host directory.
ENV STATE_DIR=/data
# World-writable: the container runs as the certificates' owner (compose.yaml: user), whose uid
# may not be node's. compose.yaml mounts ./state over it; this is only the no-mount fallback.
RUN mkdir -p /data && chmod 1777 /data
USER node
EXPOSE 8080
CMD ["node", "dist/main.js"]
