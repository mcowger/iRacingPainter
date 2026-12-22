# The build runs on the building machine and cross-compiles, so arm64 images need no emulation.
FROM --platform=$BUILDPLATFORM oven/bun:1.5-slim AS build
WORKDIR /app/viewer
COPY viewer/package.json viewer/bun.lock ./
RUN bun install --frozen-lockfile --production
COPY viewer/tsconfig.json ./
COPY viewer/src ./src
ARG TARGETARCH
ARG VERSION=""
RUN bun build --compile --target="bun-linux-$([ "$TARGETARCH" = arm64 ] && echo arm64 || echo x64)" \
      --define "IRPAINT_VERSION=\"$VERSION\"" src/web/server.ts --outfile /irpaint-web \
  && mkdir /data

FROM gcr.io/distroless/base-debian12:nonroot
LABEL org.opencontainers.image.source="https://github.com/mcowger/iRacingPainter"
LABEL org.opencontainers.image.licenses="MIT"
COPY --from=build /irpaint-web /usr/local/bin/irpaint-web
# Mount the data file, or a volume to download it into, and the paint folder.
COPY --from=build --chown=nonroot:nonroot /data /data
ENV IRPAINT_DATA=/data/cars.irpack
EXPOSE 3000
ENTRYPOINT ["irpaint-web", "--host", "0.0.0.0", "--port", "3000", "--root", "/paints"]
