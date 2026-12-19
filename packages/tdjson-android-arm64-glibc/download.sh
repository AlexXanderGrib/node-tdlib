#!/usr/bin/env bash
set -euo pipefail
curl --fail --location --retry 3 --output 'libtdjson-arm64-glibc.so.tmp' 'https://github.com/AlexXanderGrib/prebuilt-tdlib/releases/download/0.1.8.72-ba53e6a/libtdjson-arm64-glibc.so'
mv 'libtdjson-arm64-glibc.so.tmp' 'libtdjson-arm64-glibc.so'
