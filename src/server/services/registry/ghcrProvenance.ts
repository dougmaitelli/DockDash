import axios from "axios";

import { fetchRegistryToken } from "./auth.js";
import { MANIFEST_ACCEPT, REQUEST_TIMEOUT } from "./types.js";

const PROVENANCE_V1 = "https://slsa.dev/provenance/v1";
const DIGEST = /^sha256:[0-9a-f]{64}$/;

type Descriptor = { digest: string; mediaType: string; annotations?: Record<string, string> };

/** Public GHCR packages can retain BuildKit provenance even after losing their repository link. */
export async function ghcrProvenanceRepo(repository: string, tag: string, signal?: AbortSignal) {
  if (
    !/^[\w][\w.-]{0,127}$/.test(tag) ||
    !repository.split("/").every((s) => /^[\w-][\w.-]*$/.test(s))
  )
    return;

  const token = await fetchRegistryToken("ghcr.io", repository, undefined, signal);

  if (!token) return;

  const base = `https://ghcr.io/v2/${repository}`;
  const options = {
    headers: { Authorization: `Bearer ${token}`, Accept: MANIFEST_ACCEPT },
    timeout: REQUEST_TIMEOUT,
    maxContentLength: 1024 * 1024,
    signal,
  };
  const index = await axios.get<{ manifests?: Descriptor[] }>(`${base}/manifests/${tag}`, options);
  const attestation = index.data.manifests?.find(
    (entry) =>
      entry.annotations?.["vnd.docker.reference.type"] === "attestation-manifest" &&
      DIGEST.test(entry.digest),
  );

  if (!attestation) return;

  const manifest = await axios.get<{ layers?: Descriptor[] }>(
    `${base}/manifests/${attestation.digest}`,
    options,
  );
  const layer = manifest.data.layers?.find(
    (entry) =>
      entry.mediaType === "application/vnd.in-toto+json" &&
      entry.annotations?.["in-toto.io/predicate-type"] === PROVENANCE_V1 &&
      DIGEST.test(entry.digest),
  );

  if (!layer) return;

  const { data } = await axios.get(`${base}/blobs/${layer.digest}`, options);

  if (data?.predicateType !== PROVENANCE_V1) return;

  // The root build context identifies the project, unlike dependencies (base images).
  const source =
    data.predicate?.buildDefinition?.externalParameters?.request?.root?.request?.args?.[
      "vcs:source"
    ];

  if (typeof source === "string")
    return /^https:\/\/github\.com\/([\w-]+\/[\w-][\w.-]*?)(?:\.git)?\/?$/i.exec(source)?.[1];
}
