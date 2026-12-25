# Vendored proto contracts

These `.proto` files are **copied verbatim** from the master repo
(`master/contracts/`) so this service can build and run as an independent
repository. **The master repo is the source of truth** - do not edit these
copies here. To update a contract: change it in `master/contracts/`
(breaking changes need a new package version, `platform.v2`), then re-copy
the file(s) into every service that vendors them.

Vendored in shipping-service:

- `common.proto`
- `shipping.proto`
- `order.proto`

Loaded at runtime with `@grpc/proto-loader`
(`keepCase: false, longs: String, enums: String, defaults: true,
oneofs: true`) and served/called with `@grpc/grpc-js`. See
`src/grpc/common.ts`. The contracts directory can be overridden with the
`CONTRACTS_DIR` environment variable.
