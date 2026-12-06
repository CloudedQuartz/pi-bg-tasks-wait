# Isolated test bed: nothing on the host is mounted read-write.
FROM node:24-bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends procps iproute2 tmux bash ca-certificates \
 && rm -rf /var/lib/apt/lists/*
# Strict typechecking needs a compiler and node's types inside the image.
RUN npm install -g typescript@5 @types/node@24
ENV PI_CODING_AGENT_DIR=/agent
WORKDIR /work
