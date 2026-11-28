FROM node:24-bookworm-slim

WORKDIR /app
ENV NODE_ENV=production

RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 python3-pip tzdata fonts-dejavu make g++ ca-certificates curl \
  && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json* ./
RUN npm ci --no-audit --no-fund

COPY . .
RUN pip3 install --break-system-packages --no-cache-dir fpdf2

RUN mkdir -p /app/data

EXPOSE 4173
CMD ["node", "--env-file=.env", "src/server.ts"]
