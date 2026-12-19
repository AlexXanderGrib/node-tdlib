import { fileURLToPath } from "url";

/**
 * @type {string}
 */
export const tdlibPath = fileURLToPath(
  new URL("libtdjson-arm64-glibc.so", import.meta.url)
);
/**
 * @type {string}
 * @default "1.8.72"
 */
export const version = "1.8.72";
/**
 * @type {string}
 * @default "ba53e6aefe05047ca11c476bfad519c5d580e7d5"
 */
export const commit = "ba53e6aefe05047ca11c476bfad519c5d580e7d5";
