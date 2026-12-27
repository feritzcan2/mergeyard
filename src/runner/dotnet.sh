results=$(mktemp -d)
export DOTNET_CLI_TELEMETRY_OPTOUT=1 DOTNET_NOLOGO=1
echo 'Restoring packages'
dotnet restore ${target:+"$target"} || exit 2
echo 'Building'
if ! dotnet build ${target:+"$target"} --no-restore --disable-build-servers 2>&1 | tee "$results/build.log"; then
  # Only concrete compiler diagnostics are a code decision.
  if grep -Eq 'error (CS|FS|BC)[0-9]+:' "$results/build.log"; then
    echo 'Failed build: compiler diagnostics'
    exit 10
  fi
  exit 1
fi
echo 'Testing'
status=0
dotnet test ${target:+"$target"} --no-build --no-restore --logger 'console;verbosity=minimal' --logger trx --results-directory "$results" || status=$?
count() {
  find "$results" -name '*.trx' -exec grep -ho '<Counters [^>]*' {} + |
    sed -n "s/.* $1=\"\([0-9]*\)\".*/\1/p" | awk '{ n += $1 } END { print n + 0 }'
}
passed=$(count passed)
failed=$(count failed)
if [ $((passed + failed)) -eq 0 ] || { [ "$status" -ne 0 ] && [ "$failed" -eq 0 ]; }; then
  echo 'Test execution incomplete. Check the selected project.'
  exit 1
fi
if [ "$failed" -gt 0 ]; then
  echo "Failed test results: $failed"
  exit 10
fi
echo "Verified test results: $passed"
