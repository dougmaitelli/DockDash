#!/bin/sh
set -eu

dir="$(git rev-parse --absolute-git-dir)/gh-actions/latest"
if [ -d "$dir/.git" ]; then
  git -C "$dir" pull --ff-only
else
  git clone --depth 1 --branch latest https://github.com/dougmaitelli/gh-actions.git "$dir"
fi
git config --local core.hooksPath "$dir/hooks"
