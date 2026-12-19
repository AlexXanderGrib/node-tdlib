/**
 * @type {string}
 */
module.exports.tdlibPath =
  typeof Bun !== "undefined" && Bun.isStandaloneExecutable
    ? require("./libtdjson-arm64-glibc.so")
    : require("path").resolve(__dirname, "libtdjson-arm64-glibc.so");
/**
 * @type {string}
 * @default "1.8.72"
 */
module.exports.version = "1.8.72";
/**
 * @type {string}
 * @default "ba53e6aefe05047ca11c476bfad519c5d580e7d5"
 */
module.exports.commit = "ba53e6aefe05047ca11c476bfad519c5d580e7d5";
