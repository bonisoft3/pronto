FROM debian:trixie@sha256:3cda3ca472ce45507a5109c6a3907093e24d9ae67d55954c9a07a45665dafba2
RUN apt-get update && apt-get install -y --no-install-recommends \
      gcc=4:14.2.0-1 libc6-dev wabt=1.0.36+dfsg+~cs1.0.36-2 quickjs=2025.04.26-1 \
      nodejs=20.19.2+dfsg-1+deb13u3 npm coreutils bc ca-certificates \
    && rm -rf /var/lib/apt/lists/*
RUN npm install -g assemblyscript@0.28.20
WORKDIR /bench
