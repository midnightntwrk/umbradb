/**
 * The SHA-256 of the committed WebAssembly, `native/ipir-sp/wasm/ipir-sp-client.wasm`, compiled into the layer so that
 * a load checks the bytes against a value the caller's code carries, not one read from beside the file. Written by
 * `native/ipir-sp/build.sh wasm` with the file and its `.sha256`; `build.sh --check` compares all three.
 */
export const IPIR_CLIENT_WASM_SHA256 = "b38f06c9c51be0d174441a667dafe640cb6893fd15df427bdf64052fefe7e95a";
