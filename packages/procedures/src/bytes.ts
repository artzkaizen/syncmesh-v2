/** Bytes as text, wherever this package runs: `btoa` is there in a browser, a worker and Bun alike. */
export const toBase64 = (bytes: Uint8Array): string => btoa(String.fromCodePoint(...bytes));

/** @throws When the text is not base64. */
export const fromBase64 = (text: string): Uint8Array<ArrayBuffer> =>
  Uint8Array.from(atob(text), (letter) => letter.codePointAt(0) ?? 0);
