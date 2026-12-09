import { equipmentHref, equipmentTag } from "./workflow";

const loopback = new Set(["localhost", "127.0.0.1", "[::1]"]);

export function equipmentLabelTarget(configuredBase: string | undefined, value: string) {
  const tag = equipmentTag.safeParse(value);
  if (!tag.success || !configuredBase) return null;
  try {
    const url = new URL(configuredBase);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password ||
        url.pathname !== "/" || url.search || url.hash) return null;
    return { href: new URL(equipmentHref(tag.data), url.origin).href, localOnly: loopback.has(url.hostname) };
  } catch {
    return null;
  }
}
