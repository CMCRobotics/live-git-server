# Base image for the build stage. Override on CERN GitLab with:
#   --build-arg BUN_IMAGE=registry.cern.ch/docker.io/oven/bun:1.3
ARG BUN_IMAGE=oven/bun:1.3

# Build stage
FROM ${BUN_IMAGE} AS builder

WORKDIR /app

# Copy package files
COPY package.json bun.lock ./

# Install dependencies
RUN bun install --frozen-lockfile

# Copy source code
COPY server.ts ./

# Build standalone executable
RUN bun run compile

# Runtime stage
# Since we have a self-contained executable, we can use a plain debian-slim image.
FROM registry.cern.ch/docker.io/debian:bookworm-slim AS runner

# Install git (required for git http-backend) and tini (for signal handling)
RUN apt-get update && apt-get install -y git tini && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Copy the compiled binary from builder
COPY --from=builder /app/live-git-server ./

# Create directories for repositories and live files
# OpenShift runs containers with an arbitrary user ID, so we need to ensure
# the group (0/root) has permissions to these directories.
RUN mkdir -p /app/repos /app/live && \
    chown -R 1001:0 /app/repos /app/live && \
    chmod -R g+w /app/repos /app/live

# Default port; override with -e PORT=... Also see HOST, BASE_URL and SECRET_TOKEN in the README
ENV PORT=3000

# Expose the server port
EXPOSE 3000

# Set user to a non-root UID (OpenShift standard)
USER 1001

# Start the server
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["./live-git-server"]
