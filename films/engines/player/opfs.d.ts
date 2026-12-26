import type { StorageBackend } from './types';
export declare const STORAGE_NO_ERROR = 0;
export declare const STORAGE_NEED_FULL_CHECK = 2;
export declare class OPFSStorage implements StorageBackend {
    private storages;
    private opened;
    onNewStorage(id: number, savePath: string, files: Array<{
        path: string;
        size: number;
    }>): Promise<void>;
    onRemoveStorage(id: number): Promise<void>;
    read(id: number, fileIndex: number, offset: number, len: number): Uint8Array | Promise<Uint8Array>;
    write(id: number, fileIndex: number, offset: number, bytes: Uint8Array): void | Promise<void>;
    release(id: number): Promise<void>;
    stop(id: number): Promise<void>;
    check(id: number): Promise<number>;
    private hasBytes;
    deleteFiles(id: number, _flags: number): Promise<void>;
    private openFile;
    private openFileSlow;
}
declare global {
    interface FileSystemSyncAccessHandle {
        read(buf: Uint8Array<ArrayBufferLike>, opts?: {
            at?: number;
        }): number;
        write(buf: Uint8Array<ArrayBufferLike>, opts?: {
            at?: number;
        }): number;
        flush(): void;
        close(): void;
        truncate(size: number): void;
        getSize(): number;
    }
}
