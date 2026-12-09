import { isMap, isScalar, parseDocument } from "yaml";

export const tagPattern = /^[\w][\w.-]{0,127}$/;

// Locate the literal, not just its value: replacing only its tag keeps comments,
// quoting, line endings and unrelated service definitions byte-for-byte intact.
export function indexTags(text: string) {
  const pins = new Map<string, NonNullable<ReturnType<typeof locateTag>>>();
  const doc = parseDocument(text);
  const services = doc.get("services", true);

  if (doc.errors.length || doc.warnings.length || !isMap(services) || services.anchor) return pins;

  for (const { key, value } of services.items) {
    if (!isScalar(key) || typeof key.value !== "string") continue;

    const pin = locateTag(text, value);

    if (pin) pins.set(key.value, pin);
  }

  return pins;
}

function locateTag(text: string, service: unknown) {
  if (!isMap(service) || service.anchor) return;

  const node = service.get("image", true);

  if (!isScalar(node) || node.anchor || node.tag || !node.range || typeof node.value !== "string")
    return;

  const image = node.value;
  const match = /^([\w./:-]+):([\w][\w.-]{0,127})$/.exec(image);

  if (!match) return;

  const [start, end] = node.range;
  const raw = text.slice(start, end);
  const quoted = raw === `'${image}'` || raw === `"${image}"`;

  if (!quoted && raw !== image) return;

  const tagEnd = end - Number(quoted);

  return { image, tag: match[2], start: tagEnd - match[2].length, end: tagEnd };
}
