# The build runs on the building machine and cross-compiles, so arm64 images need no emulation.
FROM --platform=$BUILDPLATFORM oven/bun:1.5-slim AS build
WORKDIR /app/viewer
COPY viewer/package.json viewer/bun.lock ./
RUN bun install --frozen-lockfile --production
COPY viewer/tsconfig.json ./
COPY viewer/src ./src
COPY viewer/backgrounds ./backgrounds
COPY capture_tools/car_paths.json ../capture_tools/
ARG TARGETARCH
ARG VERSION=""
RUN bun build --compile --target="bun-linux-$([ "$TARGETARCH" = arm64 ] && echo arm64 || echo x64)" \
      --define "IRPAINT_VERSION=\"$VERSION\"" --root . src/cli/main.ts src/extensions/codemode/worker.ts --outfile /irpaint \
  && mkdir /data /uploads

# The AI agent needs a shell and basic command-line tools.
FROM debian:bookworm-slim
LABEL org.opencontainers.image.source="https://github.com/mcowger/iRacingPainter"
LABEL org.opencontainers.image.licenses="MIT"
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl file jq ripgrep fd-find unzip \
  && ln -s /usr/bin/fdfind /usr/local/bin/fd \
  && rm -rf /var/lib/apt/lists/* \
  && useradd --uid 65532 --create-home --shell /bin/bash nonroot
COPY --from=build /irpaint /usr/local/bin/irpaint
# Mount the data file, or a volume to download it into, the paint folder, and volumes to keep saved uploads and AI projects.
COPY --from=build --chown=nonroot:nonroot /data /data
COPY --from=build --chown=nonroot:nonroot /uploads /uploads
# Writable by any user, for those who run the container as their own; a new volume copies this.
RUN install -d -m 1777 -o nonroot -g nonroot /ai
ENV IRPAINT_DATA=/data/cars.irpack IRPAINT_UPLOADS=/uploads IRPAINT_AI_DIR=/ai
USER nonroot
EXPOSE 3000
ENTRYPOINT ["irpaint", "--web", "--host", "0.0.0.0", "--port", "3000", "--root", "/paints"]
