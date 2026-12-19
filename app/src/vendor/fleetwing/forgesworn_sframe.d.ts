/* tslint:disable */
/* eslint-disable */

export class FrameReceiver {
    free(): void;
    [Symbol.dispose](): void;
    constructor(id: number, kid: bigint, key: Uint8Array);
    open(data: Uint8Array, metadata: Uint8Array): Uint8Array;
    static signed(id: number, kid: bigint, key: Uint8Array, call: Uint8Array, epoch: bigint, track: Uint8Array, _public: Uint8Array): FrameReceiver;
}

export class FrameSender {
    free(): void;
    [Symbol.dispose](): void;
    blocks_left(): bigint;
    constructor(id: number, kid: bigint, key: Uint8Array);
    public_key(): Uint8Array;
    seal(data: Uint8Array, metadata: Uint8Array): Uint8Array;
    static signed(id: number, kid: bigint, key: Uint8Array, call: Uint8Array, epoch: bigint, track: Uint8Array, seed: Uint8Array): FrameSender;
}

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_framereceiver_free: (a: number, b: number) => void;
    readonly __wbg_framesender_free: (a: number, b: number) => void;
    readonly framereceiver_new: (a: number, b: any, c: any) => [number, number, number];
    readonly framereceiver_open: (a: number, b: any, c: any) => [number, number, number];
    readonly framereceiver_signed: (a: number, b: any, c: any, d: any, e: any, f: any, g: any) => [number, number, number];
    readonly framesender_blocks_left: (a: number) => bigint;
    readonly framesender_new: (a: number, b: any, c: any) => [number, number, number];
    readonly framesender_public_key: (a: number) => [number, number, number];
    readonly framesender_seal: (a: number, b: any, c: any) => [number, number, number];
    readonly framesender_signed: (a: number, b: any, c: any, d: any, e: any, f: any, g: any) => [number, number, number];
    readonly ring_core_0_17_14__bn_mul_mont: (a: number, b: number, c: number, d: number, e: number, f: number) => void;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __externref_table_dealloc: (a: number) => void;
    readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
