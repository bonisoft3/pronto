#!/bin/sh
set -eu
# Separate processes release each build graph before evaluating the next.
find ./testdata/emit -type d -exec sh -ec '
  for package do
    cue vet -c "$package"
  done
' sh {} +
