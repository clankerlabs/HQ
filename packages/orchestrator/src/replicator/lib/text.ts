// Two small rules about text that the rewriter, the leak gate and the export all go by.

/** Whether a file is text, by git's own rule: no NUL in its first 8000 bytes. */
export const isText = (buf: Buffer) => !buf.subarray(0, 8000).includes(0);
