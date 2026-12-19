import type { ParsedTag } from "../../lib/tagParser.js";
import { TagParser } from "../../lib/tagParser.js";
import { scanPages, scanTagPages } from "./tagScan.js";
import type { ManifestTag, TagPages } from "./types.js";

const MAX_VERSION_PAGES = 5;
const MAX_PROBES = 12;
const PROBE_BATCH = 3;

export interface ProbeSource extends TagPages<string> {
  digestFor(tag: string): Promise<string | null>;
}

type Candidate = { tag: string; parsed: ParsedTag; conventional: boolean };

function isFullRelease(candidate: Candidate): boolean {
  return candidate.conventional && !candidate.parsed.suffix && candidate.parsed.parts.length >= 3;
}

function preferred(a: Candidate, b: Candidate): number {
  return (
    TagParser.compareSemVer(b.parsed, a.parsed) ||
    b.parsed.parts.length - a.parsed.parts.length ||
    Number(!!a.parsed.suffix) - Number(!!b.parsed.suffix) ||
    Number(b.conventional) - Number(a.conventional)
  );
}

/** A single lookup for both running and target manifest digests. */
export class DigestVersions {
  private readonly best = new Map<string, Candidate>();
  private readonly major: string | undefined;

  constructor(
    tag: string,
    private readonly digests: readonly string[],
  ) {
    this.major = /^v?(\d+)$/.exec(tag)?.[1];
  }

  private candidate(tag: string): Candidate | null {
    // Only probe valid registry tag names, never arbitrary paths from the listing.
    if (!/^\w[\w.-]{0,127}$/.test(tag)) return null;

    const parsed = TagParser.extractSemVer(tag);

    if (!parsed || (this.major && !parsed.version.startsWith(`${this.major}.`))) return null;

    return { tag, parsed, conventional: TagParser.prefixMatches(parsed.prefix, "") };
  }

  private record(digest: string, candidate: Candidate): void {
    const previous = this.best.get(digest);

    if (previous) {
      // A distro alias such as alpine3.21 can be numerically newer than the app itself.
      const rank = Number(isFullRelease(previous)) - Number(isFullRelease(candidate));

      if ((rank || preferred(candidate, previous)) >= 0) return;
    }

    this.best.set(digest, candidate);
  }

  get matches(): Map<string, string> {
    const matches = new Map<string, string>();

    for (const [digest, { tag }] of this.best) matches.set(digest, tag);

    return matches;
  }

  /** Hub and Packages supply manifest digests directly, without individual probes. */
  scan(source: TagPages<ManifestTag>, signal: AbortSignal) {
    return scanPages(
      source,
      MAX_VERSION_PAGES,
      (page) => {
        for (const { name, digest } of page) {
          if (!digest || !this.digests.includes(digest)) continue;

          const candidate = this.candidate(name);

          if (candidate) this.record(digest, candidate);
        }

        // Keep looking past minor aliases and variants for a conventional full release.
        return this.digests.every((digest) => {
          const match = this.best.get(digest);

          return match && isFullRelease(match);
        });
      },
      signal,
    );
  }

  /** Registry v2 lists names only. Probe a bounded set in preference order. */
  async probe(source: ProbeSource, signal: AbortSignal): Promise<void> {
    const { tags } = await scanTagPages(source, undefined, signal, MAX_VERSION_PAGES);

    if (signal.aborted) return;

    const candidates: Candidate[] = [];

    for (const tag of tags) {
      const candidate = this.candidate(tag);

      if (candidate) candidates.push(candidate);
    }

    candidates.sort(preferred);

    // Give each numeric release a chance before spending probes on its other spellings
    // and image variants. A variant can still match a different requested digest.
    const releases: Candidate[] = [];
    const aliases: Candidate[] = [];

    for (const candidate of candidates) {
      const previous = releases.at(-1);

      if (previous && TagParser.compareSemVer(candidate.parsed, previous.parsed) === 0) {
        if (aliases.length < MAX_PROBES) aliases.push(candidate);
      } else {
        releases.push(candidate);

        if (releases.length === MAX_PROBES) break;
      }
    }

    let remaining = MAX_PROBES;

    for (const group of [releases, aliases]) {
      const limit = Math.min(group.length, remaining);

      for (let i = 0; i < limit; i += PROBE_BATCH) {
        if (signal.aborted || this.digests.every((digest) => this.best.has(digest))) return;

        const batch = group.slice(i, Math.min(i + PROBE_BATCH, limit));
        const digests = await Promise.all(batch.map(({ tag }) => source.digestFor(tag)));

        batch.forEach((candidate, index) => {
          const digest = digests[index];

          if (digest && this.digests.includes(digest)) this.record(digest, candidate);
        });
      }

      remaining -= limit;
    }
  }
}
