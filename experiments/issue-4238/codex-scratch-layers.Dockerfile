FROM alpine:3.23

ENV HOME=/home/box
RUN mkdir -p "$HOME/.codex/tmp/arg0-linux/inherited" && \
    touch "$HOME/.codex/tmp/arg0-linux/inherited/.lock" && \
    chown -R 65534:65534 "$HOME"

USER 65534:65534
RUN test -e "$HOME/.codex/tmp/arg0-linux/inherited/.lock"

RUN rm -rf -- "$HOME/.codex/tmp/arg0-linux" && \
    test ! -e "$HOME/.codex/tmp/arg0-linux/inherited" && \
    mkdir -p "$HOME/.codex/tmp/arg0-linux/registration" && \
    printf '[mcp_servers.playwright]\ncommand = "npx"\n' > "$HOME/.codex/config.toml" && \
    rm -rf -- "$HOME/.codex/tmp/arg0-linux"

RUN test ! -e "$HOME/.codex/tmp/arg0-linux" && \
    mkdir -p "$HOME/.codex/tmp/arg0-linux/verification" && \
    grep -Fx '[mcp_servers.playwright]' "$HOME/.codex/config.toml" && \
    rm -rf -- "$HOME/.codex/tmp/arg0-linux"

RUN grep -Fx '[mcp_servers.playwright]' "$HOME/.codex/config.toml" && \
    test ! -e "$HOME/.codex/tmp/arg0-linux"
