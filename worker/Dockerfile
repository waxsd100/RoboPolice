# syntax=docker/dockerfile:1
FROM rust:1-bookworm AS builder
WORKDIR /build

COPY Cargo.toml Cargo.lock* ./
RUN mkdir -p src/bin \
  && printf 'pub fn _stub() {}\n' > src/lib.rs \
  && printf 'fn main() {}\n' > src/main.rs \
  && printf 'fn main() {}\n' > src/bin/parity_cli.rs \
  && cargo build --release --bin robopolice-worker \
  && rm -rf src

COPY src ./src
RUN touch src/lib.rs src/main.rs \
  && cargo build --release --bin robopolice-worker \
  && strip target/release/robopolice-worker

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && useradd --system --uid 10001 --no-create-home --shell /usr/sbin/nologin worker

COPY --from=builder /build/target/release/robopolice-worker /usr/local/bin/robopolice-worker
USER 10001
EXPOSE 8081
ENTRYPOINT ["/usr/local/bin/robopolice-worker"]
