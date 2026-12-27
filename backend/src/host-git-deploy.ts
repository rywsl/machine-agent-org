import { loadDeployKeySigner } from "./git-credentials";
import { sshFingerprint } from "./git-ssh-policy";
import { requireExecution } from "./execution-model";

/** Use the public key for duplicate detection even if the same deploy key
 * was encrypted with a different passphrase or exported in another format. */
export function deployIdentity(root: string, repoId: string, fingerprint: string, passphrase?: string) {
  const signer = loadDeployKeySigner(root, repoId, repoId, passphrase);
  try {
    const version = sshFingerprint(signer.publicKeyBlob);
    requireExecution(version === fingerprint, "GIT_IDENTITY_INVALID");
    return { version };
  } finally { void signer.close(); }
}
