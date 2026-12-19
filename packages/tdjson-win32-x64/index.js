/**
 * @type {string}
 */
module.exports.tdlibPath =
  typeof Bun !== "undefined" && Bun.isStandaloneExecutable
    ? require("./tdjson-x64.dll")
    : require("path").resolve(__dirname, "tdjson-x64.dll");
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
