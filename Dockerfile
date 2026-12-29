# Builds two images from one file (docker-compose.yml picks them by "target"):
#   api: the Express backend     web: the built frontend + routing to the api

# ---- Build frontend and backend ----
FROM node:24-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
# Install scripts are skipped: only the unused tfjs-node package needs them.
RUN npm ci --ignore-scripts
COPY . .
# These are baked into the public frontend, so never put secrets here.
ARG VITE_CLERK_PUBLISHABLE_KEY
ARG VITE_API_BASE_URL
RUN npm run build && npm run build:api

# ---- Packages needed at runtime only ----
FROM node:24-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts

# ---- Backend ----
FROM node:24-slim AS api
WORKDIR /app
ENV NODE_ENV=production
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY server/model ./server/model
COPY --from=build /app/server/dist ./server/dist
USER node
EXPOSE 8000
CMD ["node", "server/dist/index.js"]

# ---- Frontend ----
FROM caddy:2-alpine AS web
COPY --from=build /app/dist /srv
COPY <<'CADDY' /etc/caddy/Caddyfile
{
	admin off
	auto_https off
	servers {
		# keep the visitor details passed on by the main Caddy
		trusted_proxies static private_ranges
	}
}
:3000 {
	encode gzip

	# Some paths (/chat, /weather, /schemes) are both a page and an API.
	# Browsers opening a page ask for text/html; everything else is an API call.
	# If you add a new top-level API path, add it here too.
	@api {
		path /api/* /advisory /analyze /chat /classes /health /history/* /market/* /ndvi/* /schemes /schemes/* /users/* /voice/* /weather /weather/* /webhooks/*
		not header Accept *text/html*
	}
	handle @api {
		reverse_proxy krishi-mitra-api:8000
	}

	handle {
		root * /srv
		@assets path /assets/*
		header @assets Cache-Control "public, max-age=31536000, immutable"
		@pages not path /assets/*
		header @pages Cache-Control "no-cache"
		try_files {path} /index.html
		file_server
	}
}
CADDY
EXPOSE 3000
