#!/bin/sh
# Box and hosted Ubuntu 24.04 runners also carry third-party repositories.
# Use Noble's signed distribution sources for both metadata and packages.
set -eu

ubuntu_apt() {
  apt-get -o Dir::Etc::sourcelist=/etc/apt/sources.list.d/ubuntu.sources \
    -o Dir::Etc::sourceparts=- -o Acquire::Retries=3 "$@"
}

export DEBIAN_FRONTEND=noninteractive
ubuntu_apt update --error-on=any
ubuntu_apt install -y --no-install-recommends "$@"
