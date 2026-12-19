#!/bin/bash
# Run by images/features/test-features.sh (or `devcontainer features test`) in a container where the Feature is installed.
source dev-container-features-test-lib

check "postgres 15 is installed" test -x /usr/lib/postgresql/15/bin/postgres
check "the client is installed" bash -c 'psql --version | grep -F 15'
check "the major is exported" test "$FACTORY_PG_MAJOR" = 15

reportResults
