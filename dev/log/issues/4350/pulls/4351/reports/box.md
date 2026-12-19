[Hive Mind run 50122412248](https://github.com/link-assistant/hive-mind/actions/runs/50122412248/job/154550262520) used box-dind 2.10.7. A refresh for unrelated Ubuntu OCR packages failed with exit 100 when CRAN's noble-cran40 Packages.gz contained 85436 bytes and the Release metadata expected 86550. Box registers cran.list during the full image build. The Release availability check at registration cannot protect future refreshes.

Reproduce the dependency in a disposable container, without waiting for the intermittent mirror skew.

```bash
docker run --rm --user root --entrypoint sh ghcr.io/link-foundation/box-dind:2.10.7 -c '
  test -s /etc/apt/sources.list.d/cran.list || exit 2
  apt-get --print-uris update | grep cran
  echo "deb file:/missing-cran noble-cran40/" >/etc/apt/sources.list.d/cran.list
  apt-get update && apt-get install -y tesseract-ocr
'
```

The unavailable repository blocks the install before it begins. Workaround tested downstream in link-assistant/hive-mind#4351 is to pass `-o Dir::Etc::sourcelist=/etc/apt/sources.list.d/ubuntu.sources -o Dir::Etc::sourceparts=-` to both Ubuntu-only operations. Please consider offering that scoped helper in common.sh, or disabling optional sources after provisioning with a documented way to enable them when updating R. Keep hash and signature validation enabled.
