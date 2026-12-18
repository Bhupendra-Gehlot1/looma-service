ARG BIMG_TAG=core
FROM credsre/node22-kms:${BIMG_TAG} AS builder

WORKDIR /workdir

ENV NODE_ENV=development

# Manifests first, so dependency install caches independently of source changes.
COPY package.json package-lock.json .npmrc ./

RUN npm ci --include=dev --ignore-scripts

COPY . .

RUN npm run build

ARG BIMG_TAG=core
FROM credsre/node22-kms:${BIMG_TAG} AS runtime

WORKDIR /workdir

ENV NODE_ENV=production

# procps supplies `ps`, which pm2 needs. git is what the Pages feature (PAGES_GIT_DIR) runs.
RUN apt-get update \
    && apt-get install -y --no-install-recommends procps git \
    && rm -rf /var/lib/apt/lists/*

RUN npm install -g pm2@5.4.3

COPY package.json package-lock.json .npmrc ./

RUN npm ci --omit=dev --ignore-scripts

COPY --from=builder /workdir/dist ./dist
COPY ecosystem.config.js ./

EXPOSE 4000

CMD ["pm2-runtime", "ecosystem.config.js"]
