/**
 * The SHA-256 of the committed WebAssembly, `native/ipir-sp/wasm/ipir-sp-client.wasm`, compiled into the layer so that
 * a load checks the bytes against a value the caller's code carries, not one read from beside the file. Written by
 * `native/ipir-sp/build.sh wasm` with the file and its `.sha256`; `build.sh --check` compares all three.
 */
export const IPIR_CLIENT_WASM_SHA256 = "45d7d6a9cad2a3f5cbfc53b7df566d047bfeae1ebbab4d0a6912782d6f59389c";
