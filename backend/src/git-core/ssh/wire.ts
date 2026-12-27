export function sshString(value: Uint8Array | string): Buffer {
  const bytes = typeof value === "string" ? Buffer.from(value, "utf8") : Buffer.from(value);
  const output = Buffer.alloc(4 + bytes.length);
  output.writeUInt32BE(bytes.length, 0);
  bytes.copy(output, 4);
  return output;
}

export function sshU32(value: number): Buffer {
  const output = Buffer.alloc(4);
  output.writeUInt32BE(value >>> 0, 0);
  return output;
}

export function sshNameList(values: readonly string[]): Buffer { return sshString(values.join(",")); }

export function readSshString(input: Buffer, offset: number): { value: Buffer; next: number } {
  if (offset + 4 > input.length) throw new Error("SSH wire string truncated");
  const length = input.readUInt32BE(offset);
  const start = offset + 4;
  const end = start + length;
  if (end > input.length) throw new Error("SSH wire string truncated");
  return { value: input.subarray(start, end), next: end };
}

export function readSshU32(input: Buffer, offset: number): { value: number; next: number } {
  if (offset + 4 > input.length) throw new Error("SSH uint32 truncated");
  return { value: input.readUInt32BE(offset), next: offset + 4 };
}

export function readSshNameList(input: Buffer, offset: number): { values: string[]; next: number } {
  const value = readSshString(input, offset);
  const text = value.value.toString("ascii");
  return { values: text ? text.split(",") : [], next: value.next };
}

export function sshMpint(value: Uint8Array): Buffer {
  let bytes = Buffer.from(value);
  while (bytes.length > 1 && bytes[0] === 0) bytes = bytes.subarray(1);
  if (bytes.length && (bytes[0]! & 0x80)) bytes = Buffer.concat([Buffer.from([0]), bytes]);
  return sshString(bytes);
}
