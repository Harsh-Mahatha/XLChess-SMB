
FROM node:22-bookworm-slim

WORKDIR /app

# Install dependencies for all npm workspaces.
COPY package*.json ./
COPY apps/api/package.json ./apps/api/package.json
COPY apps/worker/package.json ./apps/worker/package.json
COPY packages/shared/package.json ./packages/shared/package.json

RUN npm ci --include=dev

# Copy the complete repository, including runtime config and graphics assets.
COPY . .

# Build the shared package and API only.
RUN npm run build -w @smb/shared \
    && npm run build -w @smb/api

ENV NODE_ENV=production
ENV PORT=4000

EXPOSE 4000

# Run as the unprivileged Node user.
USER node

# Container health check.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:4000/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["npm", "run", "start", "-w", "@smb/api"]
