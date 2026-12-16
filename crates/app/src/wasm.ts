import type { BridgeResponse } from "./types";

interface WasmExports {
  memory: WebAssembly.Memory;
  inkeri_alloc(len: number): number;
  inkeri_dealloc(pointer: number, len: number): void;
  inkeri_dispatch(pointer: number, len: number): number;
  inkeri_result_len(): number;
}

export class WasmBridge {
  constructor(private readonly exports: WasmExports) {}

  request(payload: unknown): BridgeResponse {
    const bytes = new TextEncoder().encode(JSON.stringify(payload));
    const pointer = this.exports.inkeri_alloc(bytes.length);
    try {
      new Uint8Array(this.exports.memory.buffer, pointer, bytes.length).set(bytes);
      const responsePointer = this.exports.inkeri_dispatch(pointer, bytes.length);
      const responseLength = this.exports.inkeri_result_len();
      const view = new Uint8Array(
        this.exports.memory.buffer,
        responsePointer,
        responseLength,
      );
      return JSON.parse(new TextDecoder().decode(view)) as BridgeResponse;
    } finally {
      this.exports.inkeri_dealloc(pointer, bytes.length);
    }
  }
}

let loading: Promise<WasmBridge> | null = null;

export function loadBridge(): Promise<WasmBridge> {
  loading ??= instantiate();
  return loading;
}

async function instantiate(): Promise<WasmBridge> {
  const url = new URL("inkeri_core_wasm.wasm", document.baseURI);
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`failed to fetch ${url}: ${response.status}`);
  }
  const { instance } = await WebAssembly.instantiate(await response.arrayBuffer(), {});
  return new WasmBridge(instance.exports as unknown as WasmExports);
}
