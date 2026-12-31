# Build stage runs natively on the build host: its output (dist/) is plain JS.
FROM --platform=$BUILDPLATFORM node:26-alpine AS builder

WORKDIR /app

# Node 25+ no longer ships corepack. Keep version in sync with package.json "packageManager".
RUN npm install -g --allow-scripts=pnpm pnpm@12.31.0

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile

COPY . .
RUN pnpm run build

# Runtime stage uses the target platform (linux/arm64 for the RPi4).
FROM node:26-alpine AS runner

WORKDIR /app

RUN npm install -g --allow-scripts=pnpm pnpm@12.31.0

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --prod --frozen-lockfile

COPY --from=builder /app/dist ./dist

# Start the bot
CMD ["node", "dist/index.js"]
