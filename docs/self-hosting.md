# Install and self-host Takuto

## Install

Use npm and Node.js 22.13 or later on the 22.x line, or Node.js 24 or later.
Once the package is published to npm, install the `takuto` executable globally:

```sh
npm install --global takuto
```

Global installation writes to npm's global prefix, not the working project.
Takuto ships prebuilt JavaScript, requires no install hooks, and does not start
any services during installation. Make sure npm's global binary directory is
on your `PATH`. Run `takuto` without arguments to print the installed version
without starting a server.

To try the package before publishing, run `npm ci` and `npm pack` from a Takuto
checkout. Install the tarball locally with `npm install --global /absolute/path/to/takuto-X.Y.Z.tgz`,
using the filename printed by `npm pack`. Packing builds the executable and
includes the root MIT license and versioned HTTP API contract; it does not
publish anything.

## Start one server

First [provision client access](workspace-security.md#configure-the-server) in
a private JSON file outside repositories. Use the same absolute data directory
on every restart. On a POSIX shell:

```sh
export TAKUTO_ACCESS_FILE=/absolute/path/to/access.json
export TAKUTO_DATA_DIR=/absolute/path/to/takuto-data
takuto serve
```

The server runs in the foreground and prints its API URL (by default
`http://127.0.0.1:3000/v1`). `TAKUTO_PORT=0` selects an available port. Keep the
listener on loopback; for remote clients, use authenticated TLS transport or an
SSH tunnel. Requests require a client Bearer token and an authorized workspace.
See the [remote API walkthrough](remote-api.md#try-a-disconnection-posix-shell-and-curl)
for a complete request and replay example.

Use one server and one persistent local directory for the SQLite databases and
sidecar files. See [single-node storage](persistence.md#keep-one-local-volume)
for volume and backup precautions. If `TAKUTO_DATA_DIR` is unset, the server
creates `.takuto` under its working directory at startup, not at installation.
No broker, external database, model provider, or worker is required to start the
HTTP server. Model generation is opt-in; sandboxed tool execution requires a
separately configured worker. `serve-reference` remains an alias for `serve`.

The MIT license permits reuse, modification and redistribution with the copyright
and permission notices preserved. Unlike Apache-2.0, it does not include an
explicit patent grant. The complete terms are in [LICENSE](../LICENSE).
