import { mkdtempSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BlobProvider } from "./providers";
import { gitBundle, objectDigest, publishedPrefix, readGitBundle, validRef, type GitObjects } from "./machine-git-pack";

const branchPrefix = "refs/heads/";
const draftPrefix = "refs/mao/drafts/";
const commitIdentity = /^(?:author|committer) (.+) -?\d+ [+-]\d{4}$/;
const jsonFilename = /\.(?:json|jsonl|ndjson)$/i;
type GitObject = "blob" | "tree" | "commit";
type BlobRewrite = (bytes: Uint8Array) => Uint8Array;

function invalid(): never { throw new Error("invalid Machine Git archive"); }

/** Rebuild the history reachable from the branches and draft refs used by Machine bundles. */
export async function rewriteLinkedGitBundle(blob: BlobProvider, digest: string, replace: BlobRewrite, replaceJson?: BlobRewrite):
Promise<{ digest: string; size: number; commits: Map<string, string> } | undefined> {
  const checkMetadata = (bytes: Uint8Array) => {
    const replacement = replace(new Uint8Array(bytes));
    if (replacement.length !== bytes.length || bytes.some((byte, index) => byte !== replacement[index])) {
      throw new Error("Machine Git archive contains a linked credential in metadata");
    }
  };
  const root = mkdtempSync(join(tmpdir(), "mao-linked-git-"));
  try {
    const original = join(root, "original.bundle");
    await blob.getFile(digest, original);
    // Linked archives are self-contained. Parse and validate the bundle once,
    // then rewrite only its in-memory object graph.
    const local = readGitBundle(await readFile(original));
    const { format } = local;
    const validId = (id: string) => /^[a-f0-9]+$/.test(id) && id.length === format.oidHexLength;
    const refs = new Map<string, string>();
    for (const [ref, id] of local.refs) {
      if (!validId(id) || !validRef(ref, format) || ref.startsWith(publishedPrefix) && ref !== publishedPrefix + id || refs.has(ref)) invalid();
      if (ref.startsWith(branchPrefix)) checkMetadata(Buffer.from(ref.slice(branchPrefix.length)));
      refs.set(ref, id);
    }
    const rewritten: GitObjects = new Map();
    const mappings: Record<GitObject, Map<string, string>> = { blob: new Map(), tree: new Map(), commit: new Map() };
    // The same Git blob can be referenced by ordinary, structured, and symlink entries.
    const jsonBlobs = new Map<string, string>();
    const active = new Set<string>();
    const rewrite = async (id: string, type: GitObject, json = false): Promise<string> => {
      const structured = type === "blob" && json && replaceJson;
      const mapping = structured ? jsonBlobs : mappings[type];
      const cached = mapping.get(id);
      if (cached) return cached;
      if (active.has(id)) invalid();
      active.add(id);
      const object = local.objects.get(id);
      if (object?.kind !== type) invalid();
      const raw = Buffer.from(object.body);
      let updated = raw;
      if (type === "blob") {
        const replacement = (structured || replace)(raw);
        if (replacement !== raw) updated = Buffer.from(replacement);
      } else if (type === "tree") {
        for (let offset = 0; offset < raw.length;) {
          const space = raw.indexOf(32, offset);
          const end = raw.indexOf(0, offset);
          if (space <= offset || space >= end - 1 || end + 1 + format.oidBytes > raw.length) invalid();
          const mode = raw.toString("ascii", offset, space);
          const name = raw.subarray(space + 1, end);
          checkMetadata(name);
          offset = end + 1 + format.oidBytes;
          if (mode === "160000") continue; // A gitlink names a commit in an external repository.
          if (!["40000", "100644", "100755", "120000"].includes(mode)) invalid();
          const previous = raw.toString("hex", end + 1, offset);
          const jsonFile = (mode === "100644" || mode === "100755") && jsonFilename.test(raw.toString("latin1", space + 1, end));
          const next = await rewrite(previous, mode === "40000" ? "tree" : "blob", jsonFile);
          if (next !== previous) raw.write(next, end + 1, format.oidBytes, "hex");
        }
      } else {
        const boundary = raw.indexOf("\n\n");
        if (boundary < 5 + format.oidHexLength) invalid();
        const headers = raw.toString("latin1", 0, boundary);
        if (!headers.startsWith("tree ")) invalid();
        const lines = headers.split("\n");
        for (const [index, line] of lines.entries()) {
          if (line.startsWith("author ") || line.startsWith("committer ")) {
            const identity = commitIdentity.exec(line)?.[1];
            if (!identity) invalid();
            checkMetadata(Buffer.from(identity, "latin1"));
          }
          if (index !== 0 && !line.startsWith("parent ")) continue;
          const previous = line.slice(index === 0 ? 5 : 7);
          if (!validId(previous)) invalid();
          const next = await rewrite(previous, index === 0 ? "tree" : "commit");
          if (next !== previous) lines[index] = (index === 0 ? "tree " : "parent ") + next;
        }
        // Latin-1 provides a one-to-one byte mapping for headers with a non-UTF-8 author name.
        updated = Buffer.concat([Buffer.from(lines.join("\n") + "\n\n", "latin1"), replace(raw.subarray(boundary + 2))]);
      }
      const next = objectDigest({ kind: type, body: updated }, format);
      rewritten.set(next, { kind: type, body: updated });
      mapping.set(id, next);
      active.delete(id);
      return next;
    };
    const updatedRefs = new Map<string, string>();
    let changed = false;
    for (const [ref, id] of refs) {
      const next = await rewrite(id, "commit");
      const updatedRef = ref === draftPrefix + id ? draftPrefix + next : ref === publishedPrefix + id ? publishedPrefix + next : ref;
      const existing = updatedRefs.get(updatedRef);
      if (existing && existing !== next) invalid();
      updatedRefs.set(updatedRef, next);
      changed ||= id !== next;
    }
    if (!changed) return undefined;
    const bytes = gitBundle(updatedRefs, rewritten, format);
    return { digest: await blob.put(bytes), size: bytes.byteLength, commits: mappings.commit };
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
}
