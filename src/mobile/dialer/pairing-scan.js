const PAIRING_PAYLOAD_PATTERN =
  /^lawlink-pair:v1:([A-Z0-9]{24})$/;

export function parsePairingPayload(rawValue) {
  if (typeof rawValue !== "string") return null;
  const match = PAIRING_PAYLOAD_PATTERN.exec(rawValue);
  return match?.[1] ?? null;
}

export function pairingScanBlockedReason(status) {
  if (status?.pendingDeviceRevocation) return "pending-revocation";
  if (status?.paired) return "paired";
  return null;
}
