# syntax=docker/dockerfile:1
#
# An always-on Inkeri peer: it keeps your devices' changes, encrypted so that
# it cannot read them, and passes them on when the devices are not online
# together.
#
# Build from the repository root:
#   docker build -f crates/p2p/Dockerfile -t inkeri-peer .
# Run (see compose.yml for the same with Compose):
#   docker run -d --name inkeri-peer --restart unless-stopped \
#     -p 4433:4433/udp -v inkeri-peer:/data inkeri-peer
# Its log prints the code to enter on one of your devices.

FROM rust:1.99.1-slim-trixie AS build
WORKDIR /src
# The workspace manifest names every member, so their manifests must be
# present; only the peer and what it depends on are compiled.
COPY Cargo.toml Cargo.lock ./
COPY crates/core crates/core
COPY crates/core-wasm crates/core-wasm
COPY crates/store crates/store
COPY crates/p2p crates/p2p
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/src/target \
    cargo build --release --locked -p inkeri-p2p \
    && cp target/release/inkeri-p2p /usr/local/bin/inkeri-p2p

FROM debian:trixie-slim
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --system --create-home --home-dir /data inkeri
COPY --from=build /usr/local/bin/inkeri-p2p /usr/local/bin/inkeri-p2p
USER inkeri
# The peer's key, its invitation and the encrypted records. If this volume
# is lost, start again and enter the new code on a device: your devices
# give the peer everything again.
VOLUME /data
ENV INKERI_DATA=/data \
    INKERI_UDP_PORT=4433
# Publishing this port lets devices reach the peer directly. Without it they
# still connect, through a relay.
EXPOSE 4433/udp
ENTRYPOINT ["inkeri-p2p", "peer"]
