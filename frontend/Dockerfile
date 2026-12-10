# syntax=docker/dockerfile:1

# Stage 1: build the static SPA (Node 20.19+ is required by Vite 7).
FROM node:20.19.5-alpine3.22 AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
# Production build: base "/", the Gateway serves the SPA under /spa/**
# (prefix stripped) and the hashed assets under /assets/** (ADR 0011).
# VITE_E2E_DIAGNOSTICS=1 (the e2e stand only, infra/compose.e2e.yml) exposes
# window.__authSceneStats so the WebGL specs can assert on the real renderer.
ARG VITE_E2E_DIAGNOSTICS=0
ENV VITE_E2E_DIAGNOSTICS=$VITE_E2E_DIAGNOSTICS
RUN npm run build

# Stage 2: nginx serves the build with an SPA fallback and sane cache rules.
FROM nginx:1.28.3-alpine
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/dist /usr/share/nginx/html
EXPOSE 80
