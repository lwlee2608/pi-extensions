#!/bin/sh
commit=$1 main=$2
git merge-base --is-ancestor "$commit" "$main" && status=0 || status=$?
case $status in
  0) echo latest ;;
  1) echo next ;;
  *) exit "$status" ;;
esac
