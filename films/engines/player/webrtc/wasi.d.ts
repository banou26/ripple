/**
 * The six WASI calls the stack imports, and all it asks of its host: random bytes, the two
 * clocks, an empty environment, standard error and exit. `memory` is read on every call because
 * growing the wasm memory replaces its buffer.
 *
 * The stack writes to standard error only when it panics, and `stderr` is given that text.
 */
export declare const wasi: (memory: () => ArrayBuffer, stderr: (text: string) => void) => {
    random_get(pointer: number, length: number): number;
    clock_time_get(id: number, _precision: bigint, out: number): number;
    environ_sizes_get(count: number, size: number): number;
    environ_get: () => number;
    fd_write(_fd: number, vectors: number, count: number, written: number): number;
    proc_exit(code: number): never;
};
