# DeepSeek Harness runtime image for Olares One: the stock Node 24 image the app already runs, plus a headless Chromium,
# fonts, and Playwright's MCP server, so an agent can open the pages it writes, play them and look at screenshots.
# pip and venv come with it: the app runs as uid 1000, so pip installs into PYTHONUSERBASE (/data/python, set by
# start.sh) and keeps packages across restarts; PIP_BREAK_SYSTEM_PACKAGES lets it past Debian's PEP 668 guard.
# Harness itself is still installed by the chart's start.sh into the app's data volume, as before.
FROM docker.io/library/node:24.22.3-bookworm
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
      chromium python3-pip python3-venv python3-dev build-essential fonts-noto-core fonts-noto-cjk fonts-noto-color-emoji fonts-liberation \
    && rm -rf /var/lib/apt/lists/*
RUN npm install -g @playwright/mcp@0.0.85 && npm cache clean --force
COPY shot /usr/local/bin/shot
RUN chmod 755 /usr/local/bin/shot && chromium --version && pip --version && playwright-mcp --help | head -5
ENV PLAYWRIGHT_CHROMIUM_EXECUTABLE=/usr/bin/chromium PIP_BREAK_SYSTEM_PACKAGES=1 PIP_DISABLE_PIP_VERSION_CHECK=1
