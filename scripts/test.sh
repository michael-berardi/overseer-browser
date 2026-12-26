#!/bin/sh
# Verify, build and test the native CLI and host, including the end-to-end socket and native-messaging test.
set -eu
cd "$(dirname "$0")/../clack"
clack verify --strict .
clack build --release --strict .
OVERSEER_BROWSER_TEST_BIN="$(pwd)/.clack-out/overseer-browser" clack test .
