/**
 * The host's answer to a signature check (`host/signed-images.ts`) in a fake ssh runner: every image
 * the script asks for comes back pinned to one fixed digest, as a host whose images are all signed
 * answers. A test of a refusal answers with an error instead.
 */
export const SIGNED_DIGEST = `sha256:${"5".repeat(64)}`;

/** The script's answer when it is a signature check, else `undefined`. */
export function answerSignedImages(script: string): string | undefined {
  if (!script.includes("hq_signed_image() {")) return undefined;
  if (!/^printf 'hq-signed-image /m.test(script)) return undefined;
  return [...script.matchAll(/^pinned=\$\(hq_signed_image '([^']+)'/gm)]
    .map((m) => `hq-signed-image ${m[1]}@${SIGNED_DIGEST}\n`)
    .join("");
}
