import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

export class ComposeFilePolicyError extends Error {}

// Atomic replacement preserves ordinary owner/group/mode, not ACLs, labels or
// other xattrs. Check the empty replacement too: it may inherit a default ACL.
export async function requirePlainFilePolicy(file: string, mode: bigint) {
  if (mode & 0o7000n) throw new ComposeFilePolicyError("Special permission bits");

  try {
    const { stdout, stderr } = await run(
      "getfattr",
      ["--no-dereference", "--absolute-names", "--match=-", "--", file],
      { timeout: 3000, maxBuffer: 65536 },
    );

    if (!stdout.trim() && !stderr.trim()) return;
  } catch {
    // Fail closed if the filesystem or runtime cannot inspect access policy.
  }
  throw new ComposeFilePolicyError("Cannot guarantee preservation of file attributes");
}
