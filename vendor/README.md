# Archived GLib security backport for GTK 3

Rookery and the GTK 0.19 crate now use upstream GLib 0.22.11 on Linux. Earlier builds used a workspace patch to share this local copy of GLib 0.18.5. The upstream 0.18 branch ends at the unpatched release. RustSec identifies 0.20.0 as the first fixed release. This archive stays outside the active dependency graph.

- [RUSTSEC-2024-0429](https://rustsec.org/advisories/RUSTSEC-2024-0429.html)
- [Published crate](https://crates.io/crates/glib/0.18.5), upstream commit `42b9caf98e03ded086362d9653ca58fe94dc8658`
- Original crate SHA-256 `233daaf6e83ae6a12a52055f568f9d7cf4671dabb78ff9560ab6da230ce00ee5`
- [Upstream fix](https://github.com/gtk-rs/gtk-rs-core/pull/1343), commit `b5a4071e439bef2b5eea76c3aa25e5ae84839e34`
- [MIT license](glib/LICENSE) and [copyright](glib/COPYRIGHT)

The only edits to the unpacked package are in `glib/src/variant_iter.rs`. In `VariantStrIter::impl_get`, declare the output pointer as `let mut p` and pass `&mut p` to GLib. Keep the original crate version. Version-only scanners may continue to report it. Do not suppress the advisory.

After building on Linux, check resolution and exercise the actual library with

```sh
cargo tree --locked --offline -p rookery-tauri -i glib --prefix none | node .github/scripts/check-glib.cjs
cargo test --locked -p rookery-tauri --test glib_backport
```

The first command verifies the shared upstream version and separately checks the archived iterator source checksum. The regression test exercises the GLib version linked into the current application.
