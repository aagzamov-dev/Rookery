#!/bin/sh
# Delay the SSH reply after the branch has changed so the review test can drop the connection.
if [ -f /tmp/rookery-test-drop-apply ]; then
    for arg do
        if [ "$arg" = "--ff-only" ]; then
            /usr/bin/git "$@" || exit "$?"
            rm -f /tmp/rookery-test-drop-apply
            touch /tmp/rookery-test-applied
            sleep 7
            exit 0
        fi
    done
fi
exec /usr/bin/git "$@"
