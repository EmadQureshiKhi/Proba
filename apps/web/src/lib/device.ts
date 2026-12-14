/** A random id for this browser profile, so the server can hold a mainnet wallet to one device at a time. */
const KEY = "proba.device-id";

export function deviceId(): string {
  let id = localStorage.getItem(KEY);
  if (!id || !/^[0-9a-f]{32}$/.test(id)) {
    id = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
    localStorage.setItem(KEY, id);
  }
  return id;
}
