# A sealed, disposable Linux desktop in which the packaged app takes part in a
# local call trial. See README.md.
FROM node:24-bookworm-slim
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends xvfb xauth dbus-x11 iptables iproute2 procps curl \
    libgtk-3-0 libnss3 libasound2 libgbm1 libxss1 libxtst6 libdrm2 libxkbcommon0 libatspi2.0-0 libcups2 libgl1-mesa-dri \
    libxcomposite1 libxdamage1 libxrandr2 libxfixes3 libpango-1.0-0 libcairo2 fonts-dejavu-core ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY start.sh run.sh /
RUN chmod +x /start.sh /run.sh
