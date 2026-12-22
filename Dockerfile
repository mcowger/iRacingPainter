FROM oven/bun:1.5-slim AS build
WORKDIR /app/viewer
COPY viewer/package.json viewer/bun.lock ./
RUN bun install --frozen-lockfile --production
COPY viewer/tsconfig.json ./
COPY viewer/src ./src
RUN bun build --compile src/web/server.ts --outfile /irpaint-web

FROM gcr.io/distroless/base-debian12:nonroot
COPY --from=build /irpaint-web /usr/local/bin/irpaint-web
# Mount the data file and the paint folder here.
ENV IRPAINT_DATA=/data/cars.irpack
EXPOSE 3000
ENTRYPOINT ["irpaint-web", "--host", "0.0.0.0", "--port", "3000", "--root", "/paints"]
