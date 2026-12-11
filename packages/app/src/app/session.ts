import { createClient } from "@preprocess/server/client";

// Who you are: a development identity until sign-in exists. `?as=<id>` sets it; it's kept for later visits.
const fromUrl = new URLSearchParams(location.search).get("as");
if (fromUrl) localStorage.setItem("preprocess.as", fromUrl);
export const me = fromUrl ?? localStorage.getItem("preprocess.as") ?? "me";
export const client = createClient({ as: me });

export function switchIdentity(id: string): void {
  localStorage.setItem("preprocess.as", id);
  const url = new URL(location.href);
  url.searchParams.set("as", id);
  location.href = url.toString();
}

export function toBase64(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

export function fromBase64(text: string): Uint8Array {
  return Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
}
