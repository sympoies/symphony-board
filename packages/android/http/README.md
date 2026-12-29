# Android HTTP plugin

Based on the MIT-licensed Rust sources of `tauri-plugin-http` 2.10.0
(crates.io SHA-256 `7620ee481cef3c8a9a2ca25b30c430439e725b849bb6085fcb883ff7ed577136`).
Only the Android shell uses this copy. The upstream response resource is
private. Keeping its command and permission plumbing lets the standard JS
client cancel requests and read headers as before.

The local change is in `ReqwestResponse` in `src/commands.rs`. It batches gzip
bytes before IPC (#977). The manifest makes bytes unconditional and adds test
dependencies. Upstream tests and generated permission files are omitted.
Run `cargo test --lib` here to check the reader. Revisit this copy when the
upstream plugin supports bounded body reads.
