FROM node:20-slim

# Install OpenSSL (Prisma needs this on slim images)
RUN apt-get update -y && apt-get install -y openssl && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Copy package files first (for Docker layer caching)
COPY package*.json ./
COPY apps/server/package*.json ./apps/server/

# Copy shared packages folder (needed because server imports @screening/shared)
COPY packages ./packages

# Install all workspace dependencies
RUN npm install

# Copy server source code
COPY apps/server ./apps/server

# Build the server (Prisma generate + TypeScript compile)
WORKDIR /app/apps/server
RUN npx prisma generate
RUN npx tsc

# Expose the port that Fly will route to
EXPOSE 8080

# Start the server
CMD ["node", "dist/index.js"]
