const digestPattern = /^sha256:[0-9a-f]{64}$/;

export type ArtifactFileGrantInput = { position: number; digest: string; size: number };

/** Validate the persisted identity of a CAS-backed artifact file grant. */
export function validateArtifactFileGrant(input: ArtifactFileGrantInput): void {
  if (!Number.isSafeInteger(input.position) || input.position < 0) {
    throw new Error("artifact file grant position is invalid");
  }
  if (typeof input.digest !== "string" || !digestPattern.test(input.digest)) {
    throw new Error("artifact file grant digest is invalid");
  }
  if (!Number.isSafeInteger(input.size) || input.size < 0) {
    throw new Error("artifact file grant size is invalid");
  }
}
