declare module "*.yaml" { const source: string; export default source; }
declare module "*.mrl" {
  const source: string;
  export default source;
}

declare module "*.md" {
  const source: string;
  export default source;
}

declare module "*/deploy/harness/deepseek-ptc-types.mjs" {
  export function stripTypeScriptTypes(source: string): string;
}

declare module "*.mjs" {
  const source: string;
  export default source;
}

declare module "bun:sqlite" {
  export const constants: { SQLITE_OPEN_READONLY: number; SQLITE_OPEN_URI: number };
  export interface Statement<T = any> {
    readonly isFinalized: boolean;
    all(...args: any[]): T[];
    get(...args: any[]): T | null;
    run(...args: any[]): { changes?: number; lastInsertRowid?: number | bigint };
    finalize(): void;
  }

  export class Database {
    constructor(path: string, options?: number | { create?: boolean; readonly?: boolean; safeIntegers?: boolean });
    static deserialize(bytes: Uint8Array, readonly?: boolean): Database;
    exec(sql: string): void;
    transaction<T>(callback: () => T): { (): T; immediate(): T };
    prepare<T = any>(sql: string): Statement<T>;
    query<T = any>(sql: string): Statement<T>;
    close(force?: boolean): void;
  }
}

declare module "bun:ffi" {
  export const CString: (pointer: unknown) => string;
  export function dlopen(path: string, symbols: Record<string, unknown>): {
    symbols: Record<string, (...args: any[]) => any>;
    close(): void;
  };
}

declare module "node:url" {
  export function pathToFileURL(path: string): URL;
}

declare module "node:util" {
  export function parseArgs<T extends Record<string, { type: "string" | "boolean"; multiple?: boolean }>>(config: {
    args: string[]; options: T; strict: true;
  }): { values: { [K in keyof T]?: T[K]["multiple"] extends true ? string[] : T[K]["type"] extends "boolean" ? boolean : string } };
  export function isDeepStrictEqual(a: unknown, b: unknown): boolean;
}

declare module "node:vm" {
  export function runInNewContext(source: string, context?: Record<string, unknown>): unknown;
}

declare module "node:zlib" {
  export function crc32(data: Uint8Array): number;
  export function deflateRawSync(bytes: Uint8Array): Buffer<ArrayBuffer>;
  export function deflateSync(bytes: Uint8Array): Buffer<ArrayBuffer>;
  export function inflateSync(bytes: Uint8Array, options: { info: true; maxOutputLength?: number }): {
    buffer: Buffer<ArrayBuffer>; engine: { bytesWritten: number };
  };
  export function inflateSync(bytes: Uint8Array, options?: { info?: false; maxOutputLength?: number }): Buffer<ArrayBuffer>;
  export interface InflateStream {
    readonly bytesWritten: number;
    readonly readableEnded: boolean;
    on(event: "error", listener: (error: Error) => void): this;
    on(event: "data", listener: (chunk: Buffer) => void): this;
    write(bytes: Uint8Array, callback: (error?: Error | null) => void): boolean;
    destroy(error?: Error): this;
  }
  export function createInflate(): InflateStream;
}

declare module "node:crypto" {
  export interface KeyObject {
    readonly type: "secret" | "private" | "public";
    readonly asymmetricKeyType?: string;
    readonly asymmetricKeyDetails?: { modulusLength?: number; publicExponent?: bigint; namedCurve?: string };
    export(options: { format: "pem"; type: "spki" | "pkcs1" | "pkcs8" | "sec1"; cipher?: string; passphrase?: string | Uint8Array }): string;
    export(options: { format: "der"; type: "spki" | "pkcs1" | "pkcs8" | "sec1" }): Buffer<ArrayBuffer>;
    export(options: { format: "jwk" }): JsonWebKey;
  }
  type KeyData = string | Uint8Array;
  type PemKey = { key: KeyData; format?: "pem"; passphrase?: KeyData };
  type JwkKey = { key: JsonWebKey; format: "jwk" };
  type SignatureKey = KeyData | KeyObject | { key: KeyObject | KeyData; dsaEncoding?: "der" | "ieee-p1363" };
  export function createPrivateKey(input: KeyData | PemKey | JwkKey | { key: Uint8Array; format: "der"; type: "pkcs1" | "pkcs8" | "sec1"; passphrase?: KeyData }): KeyObject;
  export function createPublicKey(input: KeyData | KeyObject | PemKey | JwkKey | { key: Uint8Array; format: "der"; type: "pkcs1" | "spki" }): KeyObject;
  export function sign(algorithm: string | null, data: Uint8Array, key: SignatureKey): Buffer<ArrayBuffer>;
  export function verify(algorithm: string | null, data: Uint8Array, key: SignatureKey, signature: Uint8Array): boolean;
  type PemPairEncoding = {
    publicKeyEncoding: { type: "spki"; format: "pem" };
    privateKeyEncoding: { type: "pkcs8"; format: "pem"; cipher?: string; passphrase?: KeyData };
  };
  type KeyParameters = { rsa: { modulusLength: number; publicExponent?: number }; ec: { namedCurve: string } };
  type KeyPair<K> = { publicKey: K; privateKey: K };
  export function generateKeyPairSync(algorithm: "ed25519" | "x25519", options: PemPairEncoding): KeyPair<string>;
  export function generateKeyPairSync<K extends keyof KeyParameters>(algorithm: K, options: KeyParameters[K] & PemPairEncoding): KeyPair<string>;
  export function generateKeyPairSync(algorithm: "ed25519" | "x25519"): KeyPair<KeyObject>;
  export function generateKeyPairSync<K extends keyof KeyParameters>(algorithm: K, options: KeyParameters[K]): KeyPair<KeyObject>;
  export function diffieHellman(options: { privateKey: KeyObject; publicKey: KeyObject }): Buffer<ArrayBuffer>;
  export function getDiffieHellman(group: "modp14"): {
    generateKeys(): Buffer;
    getPublicKey(): Buffer;
    computeSecret(otherPublicKey: Uint8Array): Buffer;
  };
  interface Digest {
    update(value: string | ArrayBufferView): this;
    digest(): Buffer<ArrayBuffer>;
    digest(format: "hex" | "base64" | "base64url" | "binary"): string;
  }
  export const randomUUID: () => string;
  export const randomBytes: (size: number) => Buffer<ArrayBuffer>;
  export const createHmac: (algorithm: string, key: KeyData | KeyObject) => Digest;
  export const timingSafeEqual: (left: Uint8Array, right: Uint8Array) => boolean;
  export const createHash: (algorithm: string) => Digest;
  interface Cipher {
    update(data: Uint8Array): Buffer;
    update(data: string, inputEncoding?: BufferEncoding): Buffer;
    final(): Buffer;
  }
  export function createCipheriv(algorithm: "aes-256-gcm", key: Uint8Array, iv: Uint8Array): Cipher & { getAuthTag(): Buffer };
  export function createCipheriv(algorithm: "aes-128-ctr" | "aes-256-ctr", key: Uint8Array, iv: Uint8Array): Cipher;
  export function createDecipheriv(algorithm: "aes-256-gcm", key: Uint8Array, iv: Uint8Array): Cipher & { setAuthTag(tag: Uint8Array): void };
}

declare module "node:fs" {
  export const openSync: (path: string, flags: string | number) => number;
  export const fstatSync: (fd: number) => ReturnType<typeof lstatSync>;
  export const closeSync: (fd: number) => void;
  export const rmdirSync: (path: string) => void;
  export const appendFileSync: (path: string, data: string | Uint8Array, options?: BufferEncoding) => void;
  export const constants: {
    readonly COPYFILE_EXCL: number;
    readonly O_RDONLY: number;
    readonly O_NOFOLLOW?: number;
    readonly O_NONBLOCK?: number;
  };
  export const linkSync: (source: string, target: string) => void;
  export const symlinkSync: (target: string, path: string, type?: "file" | "dir" | "junction") => void;
  export const mkdirSync: (...args: any[]) => void;
  export const mkdtempSync: (prefix: string) => string;
  export const readdirSync: (...args: any[]) => any[];
  export const statSync: (...args: any[]) => any;
  export const lstatSync: (...args: any[]) => any;
  export const realpathSync: (path: string) => string;
  export const cpSync: (...args: any[]) => void;
  export const copyFileSync: (source: string, target: string, mode?: number) => void;
  export const renameSync: (...args: any[]) => void;
  export const unlinkSync: (...args: any[]) => void;
  export const rmSync: (...args: any[]) => void;
  export function readFileSync(path: string | URL | number): Buffer<ArrayBuffer>;
  export function readFileSync(path: string | URL | number, encoding: BufferEncoding): string;
  export function readlinkSync(path: string | URL, encoding?: BufferEncoding): string;
  export const writeFileSync: (...args: any[]) => void;
  export const chmodSync: (...args: any[]) => void;
  export const existsSync: (...args: any[]) => boolean;
}

declare module "node:os" {
  export const homedir: () => string;
  export const tmpdir: () => string;
  export const hostname: () => string;
  export const userInfo: () => { homedir: string; uid: number };
}

declare module "node:path" {
  export const sep: string;
  export const delimiter: string;
  export const parse: (path: string) => { root: string; dir: string; base: string; ext: string; name: string };
  export const isAbsolute: (path: string) => boolean;
  export const dirname: (path: string) => string;
  export const extname: (path: string) => string;
  export const join: (...parts: string[]) => string;
  export const basename: (path: string) => string;
  export const resolve: (...parts: string[]) => string;
  export const relative: (from: string, to: string) => string;
  export const normalize: (path: string) => string;
}

declare module "node:fs/promises" {
  export const chmod: (path: string, mode: number) => Promise<void>;
  export const symlink: (target: string, path: string) => Promise<void>;
  export const lstat: (path: string) => Promise<ReturnType<typeof import("node:fs").lstatSync>>;
  export const realpath: (path: string) => Promise<string>;
  export const open: (path: string, flags: string | number, mode?: number) => Promise<{
    read(buffer: Uint8Array, offset: number, length: number, position: number | null): Promise<{ bytesRead: number }>;
    write(buffer: Uint8Array, offset: number, length: number, position: number | null): Promise<{ bytesWritten: number }>;
    writeFile(data: string | Uint8Array): Promise<void>;
    truncate(length: number): Promise<void>;
    sync(): Promise<void>;
    stat(): Promise<ReturnType<typeof import("node:fs").lstatSync>>;
    utimes(atime: Date, mtime: Date): Promise<void>;
    close(): Promise<void>;
  }>;
  export const copyFile: (source: string, target: string, mode?: number) => Promise<void>;
  export const mkdir: (...args: any[]) => Promise<void>;
  export const mkdtemp: (prefix: string) => Promise<string>;
  export const rm: (...args: any[]) => Promise<void>;
  export const unlink: (path: string) => Promise<void>;
  export const readdir: (...args: any[]) => Promise<any[]>;
  export function readFile(path: string | URL): Promise<Buffer<ArrayBuffer>>;
  export function readFile(path: string | URL, encoding: BufferEncoding): Promise<string>;
  export function readlink(path: string | URL, encoding?: BufferEncoding): Promise<string>;
  export const rename: (...args: any[]) => Promise<void>;
  export const stat: (...args: any[]) => Promise<any>;
  export const writeFile: (...args: any[]) => Promise<void>;
}

declare module "bun:test" {
  export const describe: (name: string, body: () => void) => void;
  type TestBody = () => void | Promise<void>;
  interface Test {
    (name: string, body: TestBody): void;
    (name: string, options: { timeout?: number }, body: TestBody): void;
    skipIf(condition: boolean): Test;
  }
  export const test: Test;
  export const expect: {
    (value: any): any;
    stringContaining(value: string): unknown;
    stringMatching(value: string | RegExp): unknown;
    objectContaining(value: object): unknown;
    arrayContaining(value: readonly unknown[]): unknown;
  };
}

interface BunPipeWriter {
  write(value: string | Uint8Array): number;
  flush(): number | Promise<number>;
  end(): number | Promise<number>;
}

declare const Bun: {
  readonly version: string;
  sleep(duration: number | Date): Promise<void>;
  Transpiler: new (options: { loader: "ts" | "js"; macro: false }) => { scan(source: string): unknown };
  Archive: new (bytes: Uint8Array | Blob) => { files(): Promise<Map<string, File>> };
  zstdDecompressSync(bytes: Uint8Array): Uint8Array;
  SQL: new (url: string, options?: Record<string, unknown>) => {
    unsafe<T = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<T[]>;
    reserve(): Promise<{
      unsafe<R = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<R[]>;
      release(): void;
    }>;
    begin<T>(work: (transaction: {
      unsafe<R = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<R[]>;
    }) => Promise<T> | T): Promise<T>;
    close(): Promise<void>;
    readonly options?: Record<string, unknown>;
  };
  argv: string[];
  which(executable: string): string | null;
  build(options: { entrypoints: string[]; target: "bun" }): Promise<{ outputs: Blob[] }>;
  Glob: new (pattern: string) => { match(path: string): boolean; scanSync(root: string): Iterable<string> };
  YAML: { parse(source: string): unknown; stringify(value: unknown): string };
  spawnSync(argv: string[], options?: { cwd?: string; stdin?: "ignore" | Uint8Array; stdout?: "pipe" | "inherit"; stderr?: "pipe" | "inherit" | "ignore";
    env?: Record<string, string | undefined>; timeout?: number; windowsHide?: boolean }): { exitCode: number; stdout: Uint8Array; stderr: Uint8Array };
  spawn<Input extends "pipe" | "ignore" | "inherit" | Uint8Array = "ignore">(argv: string[], options: {
    cwd?: string; env?: Record<string, string | undefined>;
    stdout?: "pipe" | "ignore" | "inherit"; stderr?: "pipe" | "ignore" | "inherit"; stdin?: Input;
    timeout?: number; windowsHide?: boolean;
  }): {
    stdout: ReadableStream<Uint8Array>; stderr: ReadableStream<Uint8Array>;
    stdin: Input extends "pipe" ? BunPipeWriter : undefined;
    pid: number; exitCode: number | null; exited: Promise<number>; kill(signal?: string | number): void;
  };
  serve(options: { port: number; hostname?: string; tls?: {key:Blob;cert:Blob}; websocket?: typeof import("./src/browser-socket").viewerWebSocket;
    fetch: (request: Request, server: import("./src/browser-socket").UpgradeServer & { timeout(request: Request, seconds: number): void }) => Response | undefined | Promise<Response | undefined> }): { url: URL; port: number; stop(closeActiveConnections?:boolean): Promise<void> };
  file(path: string): Blob & { json(): Promise<unknown> };
  write(path: string, source: unknown): Promise<number>;
};
declare const process: { env: Record<string, string | undefined>; execPath: string; platform: string; arch: string; argv: string[]; pid: number; getuid?(): number; kill(pid: number, signal: 0): boolean; cwd(): string; exit(code?: number): never; exitCode?: number; stdout: { write(value: string): boolean }; stderr: { write(value: string): boolean } };
type BufferEncoding = "utf8" | "utf-8" | "ascii" | "hex" | "base64" | "base64url" | "latin1" | "binary" | "utf16le" | "utf-16le" | "ucs2" | "ucs-2";
interface Buffer<TArrayBuffer extends ArrayBufferLike = ArrayBufferLike> extends Uint8Array<TArrayBuffer> {
  toString(encoding?: BufferEncoding, start?: number, end?: number): string;
  subarray(start?: number, end?: number): Buffer<TArrayBuffer>;
  slice(start?: number, end?: number): Buffer<ArrayBuffer>;
  copy(target: Uint8Array, targetStart?: number, sourceStart?: number, sourceEnd?: number): number;
  equals(other: Uint8Array): boolean;
  compare(other: Uint8Array): number;
  write(value: string, offset?: number, length?: number, encoding?: BufferEncoding): number;
  indexOf(value: number | string | Uint8Array, byteOffset?: number, encoding?: BufferEncoding): number;
  lastIndexOf(value: number | string | Uint8Array, byteOffset?: number, encoding?: BufferEncoding): number;
  includes(value: number | string | Uint8Array, byteOffset?: number, encoding?: BufferEncoding): boolean;
  readUInt8(offset?: number): number;
  readUIntBE(offset: number, byteLength: number): number;
  readUInt16BE(offset?: number): number;
  readUInt16LE(offset?: number): number;
  readUInt32BE(offset?: number): number;
  readUInt32LE(offset?: number): number;
  readBigUInt64LE(offset?: number): bigint;
  writeUInt16BE(value: number, offset?: number): number;
  writeUInt16LE(value: number, offset?: number): number;
  writeUInt32BE(value: number, offset?: number): number;
  writeUInt32LE(value: number, offset?: number): number;
  writeBigUInt64BE(value: bigint, offset?: number): number;
  writeBigUInt64LE(value: bigint, offset?: number): number;
}
interface BufferConstructor {
  alloc(size: number, fill?: string | number | Uint8Array, encoding?: BufferEncoding): Buffer<ArrayBuffer>;
  allocUnsafe(size: number): Buffer<ArrayBuffer>;
  from(value: string, encoding?: BufferEncoding): Buffer<ArrayBuffer>;
  from(value: ArrayBuffer | ArrayLike<number>): Buffer<ArrayBuffer>;
  from<T extends ArrayBufferLike>(value: T, offset?: number, length?: number): Buffer<T>;
  byteLength(value: string | ArrayBuffer | ArrayBufferView, encoding?: BufferEncoding): number;
  concat(values: readonly Uint8Array[], totalLength?: number): Buffer<ArrayBuffer>;
  compare(left: Uint8Array, right: Uint8Array): number;
}
declare var Buffer: BufferConstructor;
declare namespace NodeJS { type ProcessEnv = Record<string, string | undefined>; }
interface ImportMeta { main?: boolean; dir: string }
