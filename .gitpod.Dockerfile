FROM gitpod/workspace-full:latest

# Install gh and bun
RUN brew install gh
RUN brew install oven-sh/bun/bun

ENV BUN_INSTALL="/home/gitpod/.bun"
ENV PATH="${BUN_INSTALL}/bin:${PATH}"

# Install Claude Code
RUN bun install -g @anthropic-ai/claude-code

# Install Claude Profiles
RUN bun install -g @link-assistant/claude-profiles

# Install OpenCode AI
RUN bun install -g opencode-ai

# Install Lean (via elan)
RUN curl --retry 3 --retry-connrefused https://elan.lean-lang.org/elan-init.sh -sSf -o /tmp/elan-init.sh && sh /tmp/elan-init.sh -y --default-toolchain stable
ENV PATH="/home/gitpod/.elan/bin:${PATH}"

# Install Opam and Rocq (Coq theorem prover)
RUN brew install opam
RUN opam init --disable-sandboxing --auto-setup -y
RUN opam repo add rocq-released https://rocq-prover.org/opam/released
RUN if opam install rocq-prover -y; then opam exec -- rocq --version; else echo "Warning: Rocq install failed, checking Coq instead" >&2; opam install coq -y && opam exec -- coqc --version; fi
ENV PATH="/home/gitpod/.opam/default/bin:${PATH}"
