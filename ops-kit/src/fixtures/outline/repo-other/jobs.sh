#!/bin/sh
# nightly and weekly runs of the batch tool
nightly() {
  mkdir -p "$REPORT_DIR"
  echo "day" > "$REPORT_DIR/nightly.txt"
}
weekly() {
  tar czf "$REPORT_DIR/weekly.tgz" "$REPORT_DIR"
}
case "$1" in
  nightly) nightly ;;
  weekly) weekly ;;
esac
